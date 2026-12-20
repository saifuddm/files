import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LOCK_FILE_NAME, LOCK_PID_FILE_NAME } from "./paths.ts";

/**
 * The core lock (docs/ARCHITECTURE.md, Process model): one core process per data dir. `core.lock` is a
 * small SQLite file on which the owner holds a write transaction for its whole life. SQLite's file
 * lock is held by the kernel, so it is released when the owner exits or crashes: there is no stale
 * lock to detect, and no window in which two processes both believe they own it. `core.pid` names
 * the owner for the error message only. Keep the returned handle referenced: a collected handle
 * closes its connection and drops the lock.
 */
/** Another process holds the core lock. */
export class CoreLockedError extends Error {
  readonly ownerPid: number | null;
  constructor(ownerPid: number | null) {
    super(`another Tripup core is running (pid ${ownerPid ?? "unknown"})`);
    this.name = "CoreLockedError";
    this.ownerPid = ownerPid;
  }
}

export function acquireCoreLock(dataDir: string): { release(): void } {
  const path = join(dataDir, LOCK_FILE_NAME);
  const pidPath = join(dataDir, LOCK_PID_FILE_NAME);
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    if (/locked|busy/i.test((error as Error).message)) {
      throw new CoreLockedError(readPid(pidPath));
    }
    throw error;
  }
  const temp = `${pidPath}.${process.pid}.tmp`;
  writeFileSync(temp, String(process.pid), { mode: 0o600 });
  renameSync(temp, pidPath);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      if (readPid(pidPath) === process.pid) rmSync(pidPath, { force: true });
      db.exec("ROLLBACK");
      db.close();
    },
  };
}

function readPid(path: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}
