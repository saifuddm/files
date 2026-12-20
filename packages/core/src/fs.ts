import { readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";

/** Filesystem lookups that answer null instead of throwing: missing paths are normal input. */

export function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

export function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

export function readTextOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function readDirOrEmpty(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export const isDirectory = (path: string) => statOrNull(path)?.isDirectory() ?? false;
