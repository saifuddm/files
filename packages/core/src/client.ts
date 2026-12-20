import { createApiClient, type ApiClient, type CoreInfo } from "@tripup/contracts";
import { readCoreInfo } from "./core-info.ts";
import { defaultDataDir } from "./paths.ts";

/**
 * Finds the running core for a data dir and returns an API client for it (phase 3's CLI and
 * `tripup mcp` use this). Null when no core is running: core.json is missing, or its pid is gone.
 */
export function connectToCore(dataDir = defaultDataDir()): { info: CoreInfo; client: ApiClient } | null {
  const info = readCoreInfo(dataDir);
  if (!info || !isAlive(info.pid)) return null;
  return { info, client: createApiClient({ baseUrl: `http://127.0.0.1:${info.port}`, token: info.token }) };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
