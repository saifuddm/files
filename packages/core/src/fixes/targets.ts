import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, normalize, relative } from "node:path";
import { APPLICABLE_FIX_KINDS, type FixChange, type FixProposalOutput, type FixProviderOutput, type Scope } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { resolveProjectFile, TrackedFiles } from "../detect/blamable.ts";
import { realpathOfMaybeMissing, realpathOrNull } from "../fs.ts";

/**
 * Fix targets (docs/ARCHITECTURE.md, Fixes): which files a proposal may change and what each change
 * does to them. Existing targets must be writable catalog documents in the trip-up's scope, checked
 * after realpath; new files must land inside a user-authored skill directory in that scope; every
 * `oldText` must occur exactly once. Read-only documents (plugin caches, synced skills) are never
 * targets. File content is bytes: hashes are of the bytes on disk, and edits apply only to files
 * that are valid UTF-8, re-encoded without loss (a BOM is kept).
 */

export class FixRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixRejected";
  }
}

export interface PlannedChange {
  /** Realpath of the target (for new files: the resolved path to create). */
  path: string;
  newFile: boolean;
  /** Bytes now; null for a new file. */
  before: Buffer | null;
  after: Buffer;
  /** sha256 of `before`; null for a new file. */
  baseHash: string | null;
}

export const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** A file's bytes as text, or FixRejected when they are not valid UTF-8 (an edit would corrupt them). */
export function decodeUtf8(path: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new FixRejected(`${path}: not valid UTF-8 text; Tripup only edits text files`);
  }
}

/** The file's bytes, or null when it does not exist. Other read errors throw. */
export function readBytesOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The provider's shape (`edits` and a nullable `newContent` on every change) as the validated one. */
export function normalizeProviderOutput(output: FixProviderOutput): FixProposalOutput {
  return {
    kind: output.kind,
    summary: output.summary,
    rationale: output.rationale,
    changes: output.changes.map((change): FixChange => {
      if (change.newContent !== null && change.edits.length === 0) return { path: change.path, newContent: change.newContent };
      if (change.newContent !== null) throw new FixRejected(`${change.path}: a change has either edits (existing file) or newContent (new file), not both`);
      if (change.edits.length === 0) throw new FixRejected(`${change.path}: a change to an existing file needs at least one edit`);
      return { path: change.path, edits: change.edits };
    }),
  };
}

interface ScopeDocument {
  path: string;
  readOnly: boolean;
  skillDir: string | null;
}

/**
 * The files a fix in this scope may change: its writable instruction and skill documents, and, for a
 * misled_by_file proposal, its own blamed file (`blamedRel`) and nothing another proposal blamed. The
 * blamed file is resolved now (tracked, blamable, inside the project's main checkout) whether or not
 * the catalog already knows it.
 */
function scopeDocuments(db: Db, scope: Scope, blamedRel: string | null): ScopeDocument[] {
  const rows = db
    .prepare(
      scope.kind === "global"
        ? "SELECT path, kind, read_only, skill_dir FROM documents WHERE scope = 'global' AND gone_at IS NULL AND kind != 'repo_file'"
        : "SELECT path, kind, read_only, skill_dir FROM documents WHERE scope = 'project' AND project_id = ? AND gone_at IS NULL AND kind != 'repo_file'",
    )
    .all(...(scope.kind === "global" ? [] : [scope.projectId])) as Array<{ path: string; read_only: number; skill_dir: string | null }>;
  const documents = rows.map((row) => ({ path: row.path, readOnly: row.read_only === 1, skillDir: row.skill_dir }));
  if (scope.kind === "project" && blamedRel !== null) {
    const project = db.prepare("SELECT root FROM projects WHERE id = ?").get(scope.projectId) as { root: string } | undefined;
    // A fresh git list: a target is checked against the repository as it is now.
    const real = project ? resolveProjectFile(blamedRel, [project.root], new TrackedFiles()) : null;
    if (real && !documents.some((doc) => doc.path === real)) documents.push({ path: real, readOnly: false, skillDir: null });
  }
  return documents;
}

const inside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/** Applies edits to `before`: each oldText must match exactly once, and edits must not overlap. */
export function applyEdits(path: string, before: string, edits: Array<{ oldText: string; newText: string }>): string {
  const located = edits.map((edit) => {
    if (!edit.oldText) throw new FixRejected(`${path}: an edit has empty oldText`);
    const at = before.indexOf(edit.oldText);
    if (at < 0) throw new FixRejected(`${path}: oldText not found: ${JSON.stringify(edit.oldText.slice(0, 80))}`);
    if (before.indexOf(edit.oldText, at + 1) >= 0) throw new FixRejected(`${path}: oldText matches more than once: ${JSON.stringify(edit.oldText.slice(0, 80))}`);
    return { ...edit, at };
  });
  located.sort((a, b) => a.at - b.at);
  let out = "";
  let cursor = 0;
  for (const edit of located) {
    if (edit.at < cursor) throw new FixRejected(`${path}: edits overlap`);
    out += before.slice(cursor, edit.at) + edit.newText;
    cursor = edit.at + edit.oldText.length;
  }
  return out + before.slice(cursor);
}

/**
 * Resolves and checks every change of an applicable proposal against the current catalog and disk.
 * `blamedRel`: a misled_by_file proposal's subject, the one repository file it may change.
 * Throws FixRejected with the first problem.
 */
export function planChanges(db: Db, scope: Scope, output: FixProposalOutput, blamedRel: string | null = null): PlannedChange[] {
  const documents = scopeDocuments(db, scope, blamedRel);
  const byPath = new Map(documents.map((doc) => [doc.path, doc]));
  const skillDirs = [...new Set(documents.filter((doc) => !doc.readOnly && doc.skillDir).map((doc) => doc.skillDir!))];
  const seen = new Set<string>();
  return output.changes.map((change) => {
    if (!isAbsolute(change.path) || change.path.includes("\0")) throw new FixRejected(`${change.path}: target paths must be absolute`);
    const requested = normalize(change.path);
    const real = realpathOrNull(requested);
    let planned: PlannedChange;
    if ("edits" in change) {
      if (!real) throw new FixRejected(`${change.path}: does not exist; whole content is only for new files`);
      const doc = byPath.get(real);
      if (!doc) throw new FixRejected(`${change.path}: not a file a fix may change in this trip-up's scope`);
      if (doc.readOnly) throw new FixRejected(`${change.path}: read-only (plugin cache or synced skill); it is never changed`);
      const before = readFileSync(real);
      const after = Buffer.from(applyEdits(change.path, decodeUtf8(change.path, before), change.edits), "utf8");
      planned = { path: real, newFile: false, before, after, baseHash: sha256(before) };
    } else {
      if (real) throw new FixRejected(`${change.path}: already exists; change existing files with edits`);
      const target = realpathOfMaybeMissing(requested);
      if (!target || !skillDirs.some((dir) => inside(target, dir))) {
        throw new FixRejected(`${change.path}: new files may only be created inside a user-authored skill directory in this scope`);
      }
      planned = { path: target, newFile: true, before: null, after: Buffer.from(change.newContent, "utf8"), baseHash: null };
    }
    if (seen.has(planned.path)) throw new FixRejected(`${change.path}: changed twice in one proposal`);
    seen.add(planned.path);
    return planned;
  });
}

/** Text-only kinds (hook, lint_rule) are never applied: their changes are shown against what is on disk, unchecked. */
export function describeTextOnly(output: FixProposalOutput): PlannedChange[] {
  return output.changes.map((change) => {
    const path = normalize(change.path);
    let before: Buffer | null = null;
    try {
      before = readBytesOrNull(path);
    } catch {
      before = null;
    }
    const text = before === null ? null : before.toString("utf8");
    const after = "newContent" in change ? change.newContent : text === null ? change.edits.map((e) => e.newText).join("\n") : safeEdits(path, text, change.edits);
    return { path, newFile: before === null, before, after: Buffer.from(after, "utf8"), baseHash: before === null ? null : sha256(before) };
  });
}

function safeEdits(path: string, before: string, edits: Array<{ oldText: string; newText: string }>): string {
  try {
    return applyEdits(path, before, edits);
  } catch {
    return edits.map((e) => e.newText).join("\n");
  }
}

export const isApplicableKind = (kind: FixProposalOutput["kind"]) => APPLICABLE_FIX_KINDS.includes(kind);
