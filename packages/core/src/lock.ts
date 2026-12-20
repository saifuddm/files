import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOCK_FILE_NAME } from "./paths.ts";

/**
 * The core lock (docs/ARCHITECTURE.md, Process model): one core process per data dir. The lock file
 * holds the owner's pid; a lock whose pid is no longer alive is stale and replaced.
 */
export function acquireCoreLock(dataDir: string): { release(): void } {
  const path = join(dataDir, LOCK_FILE_NAME);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
      return {
        release() {
          if (readPid(path) === process.pid) unlinkSync(path);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = readPid(path);
      if (owner !== null && isAlive(owner)) {
        throw new Error(`another Tripup core is running (pid ${owner})`);
      }
      unlinkSync(path);
    }
  }
  throw new Error(`could not take the core lock at ${path}`);
}

function readPid(path: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
