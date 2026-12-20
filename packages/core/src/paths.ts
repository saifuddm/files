import { homedir } from "node:os";
import { join } from "node:path";

export const DATA_DIR_ENV = "TRIPUP_DATA_DIR";
export const DB_FILE_NAME = "tripup.db";
export const LOCK_FILE_NAME = "core.lock";
export const LOCK_PID_FILE_NAME = "core.pid";
/** Fixed working directory for provider CLI calls; ingest ignores sessions that ran here. */
export const PROVIDER_RUN_DIR_NAME = "provider-run";

export function defaultDataDir(): string {
  return process.env[DATA_DIR_ENV] || join(homedir(), "Library", "Application Support", "Tripup");
}

export const providerRunDir = (dataDir: string) => join(dataDir, PROVIDER_RUN_DIR_NAME);

/**
 * Where everything Tripup reads lives. All paths derive from `home` so tests can point the whole
 * core at a fixture home directory.
 */
export interface CorePaths {
  home: string;
  dataDir: string;
}

export function sourceRoots(home: string) {
  return {
    claude: [join(home, ".claude", "projects")],
    codex: [join(home, ".codex", "sessions"), join(home, ".codex", "archived_sessions")],
    antigravity: [
      join(home, ".gemini", "antigravity", "conversations"),
      join(home, ".gemini", "antigravity-cli", "conversations"),
    ],
  } as const;
}
