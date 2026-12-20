import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import type { DocumentScope } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { statOrNull } from "../fs.ts";
import { discoverProjectDocuments, MAX_DOCUMENT_BYTES, type CatalogFile } from "./discover.ts";
import { lineCount } from "../text.ts";
import { markdownSections } from "./markdown.ts";

/** Catalog SQL: documents, versions by content hash, sections, and per-session document hashes. */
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
      updateDocStat: db.prepare("UPDATE documents SET size = ?, mtime_ms = ?, current_hash = ?, gone_at = NULL WHERE id = ?"),
      markGone: db.prepare("UPDATE documents SET gone_at = ? WHERE id = ? AND gone_at IS NULL"),
      insertVersion: db.prepare(
        `INSERT INTO document_versions (document_id, hash, line_count, byte_size, first_observed_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (document_id, hash) DO NOTHING RETURNING id`,
      ),
      insertSection: db.prepare("INSERT INTO sections (version_id, idx, level, title, start_line, end_line) VALUES (?, ?, ?, ?, ?, ?)"),
      projectDocs: db.prepare("SELECT id, rel_path, current_hash FROM documents WHERE scope = 'project' AND project_id = ?"),
      insertSessionDoc: db.prepare(
        "INSERT INTO session_documents (session_id, document_id, hash, captured_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
      ),
      markCaptured: db.prepare("UPDATE sessions SET documents_captured_at = ? WHERE id = ?"),
    };
  }

  /**
   * Brings one scope's documents in line with what is on disk: new documents, new versions for
   * changed content, and `gone_at` for documents no longer found. Returns how many changed.
   */
  syncScope(scope: DocumentScope, projectId: number | null, files: CatalogFile[], now: string): number {
    const existing = new Map(
      (this.statements.docsInScope.all(scope, projectId) as Array<{
        id: number;
        path: string;
        size: number | null;
        mtime_ms: number | null;
        current_hash: string | null;
        gone_at: string | null;
      }>).map((row) => [row.path, row]),
    );
    let changed = 0;
    for (const file of files) {
      const row = existing.get(file.path);
      existing.delete(file.path);
      if (row && row.size === file.size && row.mtime_ms === file.mtimeMs && row.gone_at === null) continue;
      if (!row && this.statements.docByPath.get(file.path)) continue; // owned by another scope
      const id =
        row?.id ??
        (this.statements.insertDoc.get(
          scope,
          projectId,
          file.path,
          file.relPath,
          file.kind,
          file.skillName,
          file.skillDir,
          file.readOnly ? 1 : 0,
          now,
        ) as { id: number }).id;
      const hash = file.size <= MAX_DOCUMENT_BYTES ? this.recordVersion(id, file.path, now) : null;
      this.statements.updateDocStat.run(file.size, file.mtimeMs, hash, id);
      if (!row || hash !== row.current_hash || row.gone_at !== null) changed++;
    }
    for (const row of existing.values()) {
      if (row.gone_at === null) {
        this.statements.markGone.run(now, row.id);
        changed++;
      }
    }
    return changed;
  }

  /** Hashes the file and stores its version (line count, sections) if new. Null when unreadable. */
  private recordVersion(documentId: number, path: string, now: string): string | null {
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch {
      return null;
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    const text = bytes.toString("utf8");
    const version = this.statements.insertVersion.get(documentId, hash, lineCount(text), bytes.length, now) as { id: number } | undefined;
    if (version && extname(path).toLowerCase() === ".md") {
      for (const section of markdownSections(text)) {
        this.statements.insertSection.run(version.id, section.idx, section.level, section.title, section.startLine, section.endLine);
      }
    }
    return hash;
  }

  /**
   * Records the project documents as they were at the session's own root (its worktree), so
   * follow-up can tell whether the session had a fix. Documents that exist only in the worktree are
   * added to the project.
   */
  captureSessionDocuments(sessionId: number, projectId: number, projectRoot: string, sessionRoot: string, now: string) {
    const docs = new Map(
      (this.statements.projectDocs.all(projectId) as Array<{ id: number; rel_path: string; current_hash: string | null }>).map((row) => [
        row.rel_path,
        row,
      ]),
    );
    const sameCheckout = sessionRoot === projectRoot;
    if (!sameCheckout) {
      for (const file of discoverProjectDocuments(sessionRoot)) {
        if (docs.has(file.relPath)) continue;
        const path = join(projectRoot, file.relPath);
        if (this.statements.docByPath.get(path)) continue;
        const id = (this.statements.insertDoc.get("project", projectId, path, file.relPath, file.kind, file.skillName, null, 0, now) as { id: number }).id;
        docs.set(file.relPath, { id, rel_path: file.relPath, current_hash: null });
      }
    }
    for (const doc of docs.values()) {
      let hash = doc.current_hash;
      if (!sameCheckout) {
        const path = join(sessionRoot, doc.rel_path);
        const size = statOrNull(path)?.size;
        hash = size === undefined ? null : size <= MAX_DOCUMENT_BYTES ? this.recordVersion(doc.id, path, now) : null;
      }
      this.statements.insertSessionDoc.run(sessionId, doc.id, hash, now);
    }
    this.statements.markCaptured.run(now, sessionId);
  }
}
