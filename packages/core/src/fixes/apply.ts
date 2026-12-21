import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { FixChange } from "@tripup/contracts";
import { realpathOrNull } from "../fs.ts";
import { FixRejected, readBytesOrNull, sha256, type PlannedChange } from "./targets.ts";

/**
 * Writing fixes to disk (docs/ARCHITECTURE.md, Fixes). File content is bytes throughout.
 *
 * Every file change is one operation: the path must still resolve to itself (no symlink swapped in
 * since the proposal pinned its realpath), its current bytes must hash to what the operation
 * expects, existing files are replaced atomically (temp file + rename) and new files created
 * exclusively (hard link of a temp file, which fails if the path exists), and the bytes written are
 * read back and checked. Backups are written exclusively and verified against the base hash before
 * any target is touched. When an operation fails, the operations already done are undone under the
 * same checks: a file that no longer holds what Tripup wrote is never overwritten, and is reported
 * as not restored.
 */

export interface AppliedFile {
  path: string;
  newFile: boolean;
  /** Backup of the previous content, relative to the backups dir; null for new files. */
  backup: string | null;
  baseHash: string | null;
  appliedHash: string;
  /**
   * What a later version must hold to still have the fix: every edit's new text (`present`), and no
   * text an edit replaced that its new text does not contain (`absent`). Missing on applies recorded
   * before Tripup kept them; then only the applied bytes count.
   */
  keeps?: FixKeeps;
}

export interface FixKeeps {
  present: string[];
  absent: string[];
}

/** What a later version of the file must hold to still have this change. */
export function keepsOf(change: FixChange): FixKeeps {
  if ("newContent" in change) return { present: change.newContent.trim() ? [change.newContent.trim()] : [], absent: [] };
  return {
    present: change.edits.map((edit) => edit.newText.trim()).filter(Boolean),
    absent: change.edits.filter((edit) => !edit.newText.includes(edit.oldText)).map((edit) => edit.oldText),
  };
}

/** The text still has the change: every present text, and none of the absent ones. */
export function hasKeeps(text: string, keeps: FixKeeps): boolean {
  return keeps.present.every((part) => text.includes(part)) && keeps.absent.every((part) => !text.includes(part));
}

/**
 * Test seam: puts bytes at a path. `replace`: atomically over an existing file; `create`: only if the
 * path does not exist.
 */
export type WriteFile = (path: string, bytes: Buffer, mode: "replace" | "create") => void;

/** A write that failed part way; `unrestored` lists the files left in a state Tripup did not intend. */
export class FixWriteFailed extends FixRejected {
  readonly unrestored: string[];
  constructor(message: string, unrestored: string[]) {
    super(message);
    this.name = "FixWriteFailed";
    this.unrestored = unrestored;
  }
}

export function putFile(path: string, bytes: Buffer, mode: "replace" | "create") {
  const temp = join(dirname(path), `.${basename(path)}.tripup-${randomUUID()}.tmp`);
  let fileMode = 0o644;
  if (mode === "replace") fileMode = statSync(path).mode & 0o777;
  try {
    const fd = openSync(temp, "wx", fileMode);
    try {
      writeSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (mode === "replace") renameSync(temp, path);
    else linkSync(temp, path); // EEXIST when something appeared at the path: never overwritten
  } finally {
    rmSync(temp, { force: true });
  }
}

const hashOrNull = (path: string): string | null => {
  const bytes = readBytesOrNull(path);
  return bytes === null ? null : sha256(bytes);
};

/** One change of one file: from the content hashing to `expect` (null = absent) to `bytes` (null = removed). */
interface Operation {
  path: string;
  expect: string | null;
  /** The bytes `expect` refers to, for undoing the operation. */
  previous: Buffer | null;
  bytes: Buffer | null;
}

/** The path, or for a missing path its parent, must resolve to itself: no symlink anywhere along it. */
function checkPinned(path: string, exists: boolean) {
  const pinned = exists ? path : dirname(path);
  if (realpathOrNull(pinned) !== pinned) throw new FixRejected(`${path}: no longer resolves to the same file (a symlink or move along the path); refusing to write`);
}

function runOperation(op: Operation, write: WriteFile, written: () => void) {
  const current = hashOrNull(op.path);
  if (current !== op.expect) {
    throw new FixRejected(
      op.expect === null ? `${op.path}: now exists; refusing to overwrite it` : current === null ? `${op.path}: was removed` : `${op.path}: changed on disk; refusing to overwrite it`,
    );
  }
  if (op.bytes === null) {
    if (current === null) return;
    checkPinned(op.path, true);
    rmSync(op.path);
    written();
    return;
  }
  if (current === null) mkdirSync(dirname(op.path), { recursive: true });
  checkPinned(op.path, current !== null);
  write(op.path, op.bytes, current === null ? "create" : "replace");
  written();
  if (hashOrNull(op.path) !== sha256(op.bytes)) throw new FixRejected(`${op.path}: the bytes on disk after writing are not the bytes written`);
}

/** Runs the operations in order; on failure undoes the ones done and throws FixWriteFailed. */
function runAll(ops: Operation[], write: WriteFile) {
  const done: Operation[] = [];
  for (const op of ops) {
    try {
      runOperation(op, write, () => done.push(op));
    } catch (error) {
      const unrestored = undo(done, write);
      const restored = unrestored.length === 0 ? "the files already written were restored" : `NOT restored (changed since, or the restore failed): ${unrestored.join(", ")}`;
      throw new FixWriteFailed(`writing ${op.path} failed (${(error as Error).message}); ${restored}`, unrestored);
    }
  }
}

/** Undoes operations newest first; returns the paths it could not put back. */
function undo(done: Operation[], write: WriteFile): string[] {
  const unrestored: string[] = [];
  for (const op of [...done].reverse()) {
    try {
      runOperation({ path: op.path, expect: op.bytes === null ? null : sha256(op.bytes), previous: op.bytes, bytes: op.previous }, write, () => {});
    } catch {
      unrestored.push(op.path);
    }
  }
  return unrestored;
}

/**
 * The files an apply will write, with backup names (relative to the backups dir) chosen up front so
 * the journal can record them before anything is written.
 */
export function plannedFiles(changes: PlannedChange[]): AppliedFile[] {
  const dir = randomUUID();
  return changes.map((change, i) => ({
    path: change.path,
    newFile: change.newFile,
    backup: change.before === null ? null : join(dir, `${i}-${basename(change.path)}`),
    baseHash: change.baseHash,
    appliedHash: sha256(change.after),
  }));
}

/**
 * Applies planned changes: writes and verifies the backups, then every file. Each change's
 * expected base is checked again right before its write.
 */
export function applyChanges(changes: PlannedChange[], files: AppliedFile[], backupsDir: string, write: WriteFile = putFile) {
  changes.forEach((change, i) => {
    const backup = files[i]!.backup;
    if (change.before === null || backup === null) return;
    const path = join(backupsDir, backup);
    mkdirSync(dirname(path), { recursive: true });
    putFile(path, change.before, "create");
    if (sha256(readFileSync(path)) !== change.baseHash) throw new FixRejected(`${change.path}: its backup did not verify; nothing was changed`);
  });
  runAll(
    changes.map((change) => ({ path: change.path, expect: change.baseHash, previous: change.before, bytes: change.after })),
    write,
  );
}

/** A file's backup bytes, verified against its base hash. */
function backupOf(file: AppliedFile, backupsDir: string): Buffer | null {
  if (file.backup === null) return null;
  const bytes = readBytesOrNull(join(backupsDir, file.backup));
  if (bytes === null || sha256(bytes) !== file.baseHash) throw new FixRejected(`${file.path}: its backup is missing or damaged; revert it by hand`);
  return bytes;
}

/**
 * Restores what apply replaced. Refuses when any file no longer holds what apply wrote (a later edit
 * is never overwritten) or a backup does not verify; a failure part way puts back what was reverted.
 */
export function revertChanges(files: AppliedFile[], backupsDir: string, write: WriteFile = putFile) {
  const ops = files.map((file): Operation => {
    const current = readBytesOrNull(file.path);
    if (current === null || sha256(current) !== file.appliedHash) throw new FixRejected(`${file.path}: changed since the fix was applied; revert it by hand`);
    return { path: file.path, expect: file.appliedHash, previous: current, bytes: backupOf(file, backupsDir) };
  });
  runAll(ops, write);
}

/** Where each file of an apply is now. */
export function fileStates(files: AppliedFile[]): Array<"base" | "applied" | "other"> {
  return files.map((file) => {
    const current = hashOrNull(file.path);
    if (current === file.appliedHash) return "applied";
    return current === file.baseHash ? "base" : "other";
  });
}

/**
 * Reconciling an interrupted apply or revert: puts every file that holds the applied content back
 * to its base (from its verified backup, or removed when apply created it). Files holding anything
 * else are left alone. Returns the paths not at their base afterwards.
 */
export function restoreBase(files: AppliedFile[], backupsDir: string, write: WriteFile = putFile): string[] {
  const unrestored: string[] = [];
  const states = fileStates(files);
  files.forEach((file, i) => {
    if (states[i] === "base") return;
    if (states[i] === "other") {
      unrestored.push(file.path);
      return;
    }
    try {
      const current = readBytesOrNull(file.path);
      runOperation({ path: file.path, expect: file.appliedHash, previous: current, bytes: backupOf(file, backupsDir) }, write, () => {});
    } catch {
      unrestored.push(file.path);
    }
  });
  return unrestored;
}
