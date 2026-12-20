import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CoreInfo } from "@tripup/contracts";

/**
 * `<dataDir>/core.json` (docs/ARCHITECTURE.md, Process model): how the CLI, `tripup mcp`, and the
 * app find the running core. Written with mode 0600 through a temp file and rename; removed on exit.
 */

export const CORE_INFO_FILE_NAME = "core.json";

export function writeCoreInfo(dataDir: string, info: CoreInfo) {
  const path = join(dataDir, CORE_INFO_FILE_NAME);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(info, null, 2), { mode: 0o600 });
  renameSync(temp, path);
}

/** Removes core.json if it is still this core's (a newer core may have replaced it). */
export function removeCoreInfo(dataDir: string, info: CoreInfo) {
  if (readCoreInfo(dataDir)?.token === info.token) rmSync(join(dataDir, CORE_INFO_FILE_NAME), { force: true });
}

/** core.json if present and well-formed; null otherwise. Does not check that the core is alive. */
export function readCoreInfo(dataDir: string): CoreInfo | null {
  try {
    const parsed = CoreInfo.safeParse(JSON.parse(readFileSync(join(dataDir, CORE_INFO_FILE_NAME), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
