import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readTextOrNull } from "../fs.ts";
import { FixRejected, sha256, type PlannedChange } from "./targets.ts";

/**
 * Writing fixes to disk (docs/ARCHITECTURE.md, Fixes). Every file is written atomically (temp file in
 * the same directory, then rename) after its previous content is stored under `backups/`. A
 * multi-file apply that fails part way restores the files already written. Revert restores the
 * stored content under the same check: each file must still hold what apply wrote.
 */

export interface AppliedFile {
  path: string;
  newFile: boolean;
  /** Backup of the previous content, relative to the backups dir; null for new files. */
  backup: string | null;
  baseHash: string | null;
  appliedHash: string;
}

/** Test seam: the write that puts a file in place. */
export type WriteFile = (path: string, content: string) => void;

export function atomicWrite(path: string, content: string) {
  const temp = join(dirname(path), `.${basename(path)}.tripup-${randomUUID()}.tmp`);
  let mode: number | null = null;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    mode = null;
  }
  try {
    writeFileSync(temp, content, { mode: mode ?? 0o644 });
    if (mode !== null) chmodSync(temp, mode);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

const currentHash = (path: string): string | null => {
  const text = readTextOrNull(path);
  return text === null ? null : sha256(text);
};

/** Refuses when any target differs from the proposal's base (path → hash at generation, null = did not exist). */
export function checkBase(expectedBase: Record<string, string | null>) {
  for (const [path, expected] of Object.entries(expectedBase)) {
    const current = currentHash(path);
    if (current === expected) continue;
    throw new FixRejected(
      expected === null ? `${path}: now exists; it was a new file when the fix was generated` : `${path}: changed since the fix was generated; generate it again`,
    );
  }
}

/** Applies planned changes after checking every target against the proposal's base. */
export function applyChanges(changes: PlannedChange[], expectedBase: Record<string, string | null>, backupsDir: string, write: WriteFile = atomicWrite): AppliedFile[] {
  checkBase(expectedBase);
  for (const change of changes) {
    if (!(change.path in expectedBase)) throw new FixRejected(`${change.path}: not part of the generated proposal`);
  }
  const dir = join(backupsDir, randomUUID());
  mkdirSync(dir, { recursive: true });
  const applied: AppliedFile[] = changes.map((change, i) => ({
    path: change.path,
    newFile: change.newFile,
    backup: change.before === null ? null : join(basename(dir), `${i}-${basename(change.path)}`),
    baseHash: change.baseHash,
    appliedHash: sha256(change.after),
  }));
  changes.forEach((change, i) => {
    if (change.before !== null) writeFileSync(join(backupsDir, applied[i]!.backup!), change.before);
  });
  writeAll(
    changes.map((change) => ({ path: change.path, content: change.after, previous: change.before })),
    write,
  );
  return applied;
}

/** Restores what apply replaced. Refuses when any file no longer holds what apply wrote. */
export function revertChanges(files: AppliedFile[], backupsDir: string, write: WriteFile = atomicWrite) {
  for (const file of files) {
    if (currentHash(file.path) !== file.appliedHash) throw new FixRejected(`${file.path}: changed since the fix was applied; revert it by hand`);
  }
  writeAll(
    files.map((file) => ({
      path: file.path,
      content: file.backup === null ? null : readFileSync(join(backupsDir, file.backup), "utf8"),
      previous: readFileSync(file.path, "utf8"),
    })),
    write,
  );
}

/**
 * Writes each file (null content = delete); if one fails, puts back the ones already written and
 * rethrows. `previous` is each file's content before this write (null = it did not exist).
 */
function writeAll(files: Array<{ path: string; content: string | null; previous: string | null }>, write: WriteFile) {
  const done: typeof files = [];
  try {
    for (const file of files) {
      if (file.content === null) rmSync(file.path);
      else {
        mkdirSync(dirname(file.path), { recursive: true });
        write(file.path, file.content);
      }
      done.push(file);
    }
  } catch (error) {
    for (const file of done.reverse()) {
      try {
        if (file.previous === null) rmSync(file.path, { force: true });
        else atomicWrite(file.path, file.previous);
      } catch {
        // Best effort; the backup copies stay under backups/.
      }
    }
    throw new FixRejected(`writing ${files[done.length]?.path ?? "a file"} failed (${(error as Error).message}); the files already written were restored`);
  }
}
