import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { DocumentScope, Section } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { statOrNull } from "../fs.ts";
import { lineCount } from "../text.ts";
import { discoverProjectDocuments, MAX_DOCUMENT_BYTES, type CatalogFile } from "./discover.ts";
import { isUserOnlySkill, markdownSections } from "./markdown.ts";
import { hasKeeps, type AppliedFile } from "../fixes/apply.ts";

/**
 * Catalog SQL: documents, versions by content hash, observed content transitions, sections, and
 * per-session document hashes.
 *
 * Every write is split in two: a `plan*` step that does the filesystem work (discovery, reading,
 * hashing) outside any transaction, and an `apply*` step that only runs SQL, which callers wrap in a
 * short transaction. A file that exists but cannot be read is left out of the plan, so it is retried
 * next sweep instead of being recorded as absent; a session capture that would rely on such a file's
 * stale catalog row waits for the next sweep too.
 */

/** A document's content as read from disk. */
export interface DocumentContent {
  hash: string;
  lineCount: number;
  byteSize: number;
  /** null for files that are not Markdown. */
  sections: Section[] | null;
  /** A SKILL.md whose front matter makes the skill manual-only (`disable-model-invocation: true`). */
  userOnly: boolean;
  /** When this content was read: the observation time of the transition. */
  observedAt: string;
  /** The content as text, to check whether a new version still has an applied fix. */
  text: string;
}

type Content = DocumentContent | "too_large";

/** Reads and hashes a document; null when it is missing or unreadable. */
export function readDocumentContent(path: string): Content | null {
  const size = statOrNull(path)?.size;
  if (size === undefined) return null;
  if (size > MAX_DOCUMENT_BYTES) return "too_large";
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    return null;
  }
  const text = bytes.toString("utf8");
  return {
    hash: createHash("sha256").update(bytes).digest("hex"),
    lineCount: lineCount(text),
    byteSize: bytes.length,
    sections: extname(path).toLowerCase() === ".md" ? markdownSections(text) : null,
    userOnly: basename(path) === "SKILL.md" && isUserOnlySkill(text),
    observedAt: new Date().toISOString(),
    text,
  };
}

interface ScopeRow {
  id: number;
  path: string;
  size: number | null;
  mtime_ms: number | null;
  current_hash: string | null;
  gone_at: string | null;
}

export interface ScopePlan {
  scope: DocumentScope;
  projectId: number | null;
  /** Changed or new documents with their content. */
  changed: Array<{ file: CatalogFile; row: ScopeRow | undefined; content: Content }>;
  /** Documents no longer on disk, with the time that was observed. */
  gone: Array<{ row: ScopeRow; observedAt: string }>;
}

export interface CapturePlan {
  sessionId: number;
  projectId: number;
  projectRoot: string;
  /** The session ran in the main checkout: the catalog's current hashes are its hashes. */
  sameCheckout: boolean;
  /** Documents found only in the session's worktree, by relative path. */
  added: CatalogFile[];
  /** rel_path → content at the session's root (null = absent there). */
  hashes: Map<string, Content | null>;
}

export class CatalogStore {
  private readonly statements;

  constructor(db: Db) {
    this.statements = {
      docsInScope: db.prepare("SELECT id, path, size, mtime_ms, current_hash, gone_at FROM documents WHERE scope = ? AND project_id IS ?"),
      docByPath: db.prepare("SELECT id, scope, project_id FROM documents WHERE path = ?"),
      insertDoc: db.prepare(
        `INSERT INTO documents (scope, project_id, path, rel_path, kind, skill_name, skill_dir, read_only, first_observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      ),
      updateDocStat: db.prepare("UPDATE documents SET size = ?, mtime_ms = ?, current_hash = ?, user_only = ?, gone_at = NULL WHERE id = ?"),
      markGone: db.prepare("UPDATE documents SET gone_at = ?, current_hash = NULL WHERE id = ? AND gone_at IS NULL"),
      insertVersion: db.prepare(
        `INSERT INTO document_versions (document_id, hash, line_count, byte_size, first_observed_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (document_id, hash) DO NOTHING RETURNING id`,
      ),
      insertObservation: db.prepare("INSERT INTO document_observations (document_id, observed_at, hash) VALUES (?, ?, ?)"),
      insertSection: db.prepare("INSERT INTO sections (version_id, idx, level, title, start_line, end_line) VALUES (?, ?, ?, ?, ?, ?)"),
      projectDocs: db.prepare("SELECT id, path, rel_path, size, mtime_ms, current_hash, gone_at FROM documents WHERE scope = 'project' AND project_id = ?"),
      insertSessionDoc: db.prepare(
        "INSERT INTO session_documents (session_id, document_id, hash, captured_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      ),
      markCaptured: db.prepare("UPDATE sessions SET documents_captured_at = ? WHERE id = ?"),
      activeApplies: db.prepare("SELECT id, files FROM applies WHERE reverted_at IS NULL"),
      insertFixVersion: db.prepare("INSERT OR IGNORE INTO fix_versions (apply_id, path, hash) VALUES (?, ?, ?)"),
      docPath: db.prepare("SELECT path FROM documents WHERE id = ?"),
    };
  }

  /** Which documents of a scope changed on disk, with their new content. Reads files; no writes. */
  planScope(scope: DocumentScope, projectId: number | null, files: CatalogFile[]): ScopePlan {
    const existing = new Map((this.statements.docsInScope.all(scope, projectId) as unknown as ScopeRow[]).map((row) => [row.path, row]));
    const plan: ScopePlan = { scope, projectId, changed: [], gone: [] };
    for (const file of files) {
      const row = existing.get(file.path);
      existing.delete(file.path);
      if (row && row.size === file.size && row.mtime_ms === file.mtimeMs && row.gone_at === null) continue;
      const content = readDocumentContent(file.path);
      if (content !== null) plan.changed.push({ file, row, content });
    }
    const observedAt = new Date().toISOString();
    for (const row of existing.values()) if (row.gone_at === null) plan.gone.push({ row, observedAt });
    return plan;
  }

  /**
   * Brings one scope's documents in line with the plan: new documents, new versions and observed
   * transitions for changed content, `gone_at` (and a removal observation) for documents no longer
   * found. Content too large to read is an observation with a null hash (unknown), so events after
   * it are never joined to the content before. Returns how many changed.
   */
  applyScope(plan: ScopePlan): number {
    let changed = 0;
    for (const { file, row, content } of plan.changed) {
      if (!row && this.statements.docByPath.get(file.path)) continue; // owned by another scope
      const observedAt = content === "too_large" ? new Date().toISOString() : content.observedAt;
      const id =
        row?.id ??
        (this.statements.insertDoc.get(
          plan.scope,
          plan.projectId,
          file.path,
          file.relPath,
          file.kind,
          file.skillName,
          file.skillDir,
          file.readOnly ? 1 : 0,
          observedAt,
        ) as { id: number }).id;
      const hash = content === "too_large" ? null : this.recordVersion(id, content);
      this.statements.updateDocStat.run(file.size, file.mtimeMs, hash, content !== "too_large" && content.userOnly ? 1 : 0, id);
      const transition = !row || hash !== row.current_hash || row.gone_at !== null;
      if (transition) {
        this.statements.insertObservation.run(id, observedAt, hash);
        changed++;
      }
    }
    for (const { row, observedAt } of plan.gone) {
      this.statements.markGone.run(observedAt, row.id);
      this.statements.insertObservation.run(row.id, observedAt, null);
      changed++;
    }
    return changed;
  }

  /**
   * Stores the version (line count, sections) if new; returns its hash. A new version of a file an
   * applied fix wrote that still holds the fix is recorded in fix_versions, so a session that saw it
   * had the fix (docs/ARCHITECTURE.md, Follow-up).
   */
  private recordVersion(documentId: number, content: DocumentContent): string {
    const version = this.statements.insertVersion.get(documentId, content.hash, content.lineCount, content.byteSize, content.observedAt) as
      | { id: number }
      | undefined;
    // Every observation, not only new versions: a version first seen before an apply can hold its fix too.
    this.recordFixVersions(documentId, content);
    if (version && content.sections) {
      for (const section of content.sections) {
        this.statements.insertSection.run(version.id, section.idx, section.level, section.title, section.startLine, section.endLine);
      }
    }
    return content.hash;
  }

  private recordFixVersions(documentId: number, content: DocumentContent) {
    const applies = this.statements.activeApplies.all() as Array<{ id: number; files: string }>;
    if (applies.length === 0) return;
    const path = (this.statements.docPath.get(documentId) as { path: string } | undefined)?.path;
    for (const apply of applies) {
      for (const file of JSON.parse(apply.files) as AppliedFile[]) {
        if (file.path === path && file.keeps && hasKeeps(content.text, file.keeps)) this.statements.insertFixVersion.run(apply.id, file.path, content.hash);
      }
    }
  }

  /**
   * Reads the project documents as they are at the session's own root (its worktree). Null when a
   * document exists there but cannot be read: the capture is retried next sweep. In the main
   * checkout the catalog's rows are the session's hashes, so the capture also waits while any row
   * is behind the file on disk (a changed file the catalog could not read this sweep).
   */
  planCapture(sessionId: number, projectId: number, projectRoot: string, sessionRoot: string): CapturePlan | null {
    const plan: CapturePlan = { sessionId, projectId, projectRoot, sameCheckout: sessionRoot === projectRoot, added: [], hashes: new Map() };
    if (plan.sameCheckout) {
      const docs = this.statements.projectDocs.all(projectId) as Array<{ path: string; size: number | null; mtime_ms: number | null; gone_at: string | null }>;
      for (const doc of docs) {
        if (doc.gone_at !== null) continue;
        const stat = statOrNull(doc.path);
        if (stat === null || stat.size !== doc.size || stat.mtimeMs !== doc.mtime_ms) return null;
      }
      return plan;
    }
    const known = new Set((this.statements.projectDocs.all(projectId) as Array<{ rel_path: string }>).map((row) => row.rel_path));
    for (const file of discoverProjectDocuments(sessionRoot)) if (!known.has(file.relPath)) plan.added.push(file);
    for (const relPath of [...known, ...plan.added.map((file) => file.relPath)]) {
      const path = join(sessionRoot, relPath);
      const content = readDocumentContent(path);
      if (content === null && statOrNull(path) !== null) return null;
      plan.hashes.set(relPath, content);
    }
    return plan;
  }

  /**
   * Records the project documents as they were at the session's root, so follow-up can tell whether
   * the session had a fix. Documents that exist only in the worktree are added to the project. In
   * the main checkout the catalog's current hashes are the session's (null for gone documents).
   */
  applyCapture(plan: CapturePlan, now: string) {
    const docs = this.statements.projectDocs.all(plan.projectId) as Array<{ id: number; rel_path: string; current_hash: string | null; gone_at: string | null }>;
    for (const file of plan.added) {
      const path = join(plan.projectRoot, file.relPath);
      if (this.statements.docByPath.get(path)) continue;
      const id = (this.statements.insertDoc.get("project", plan.projectId, path, file.relPath, file.kind, file.skillName, null, 0, now) as { id: number }).id;
      docs.push({ id, rel_path: file.relPath, current_hash: null, gone_at: now });
    }
    for (const doc of docs) {
      let hash: string | null;
      if (plan.sameCheckout) hash = doc.gone_at === null ? doc.current_hash : null;
      else {
        const content = plan.hashes.get(doc.rel_path);
        if (content === undefined) continue; // appeared after planning; captured with the next session
        hash = content === null || content === "too_large" ? null : this.recordVersion(doc.id, content);
      }
      this.statements.insertSessionDoc.run(plan.sessionId, doc.id, hash, now);
    }
    this.statements.markCaptured.run(now, plan.sessionId);
  }
}
