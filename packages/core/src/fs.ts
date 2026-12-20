import { readdirSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";

/** Filesystem lookups that answer null instead of throwing: missing paths are normal input. */

export function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * The realpath of a path that may not exist: the nearest existing ancestor's realpath with the rest
 * appended, so a missing file under a symlinked directory (`/tmp/x` → `/private/tmp/x`, a skill
 * symlinked into ~/.claude/skills) matches the catalog's realpaths, and a new file is checked where
 * it would land. Null when no ancestor resolves.
 */
export function realpathOfMaybeMissing(path: string): string | null {
  const rest: string[] = [];
  for (let dir = normalize(path); ; dir = dirname(dir)) {
    const real = realpathOrNull(dir);
    if (real !== null) return join(real, ...rest);
    if (dirname(dir) === dir) return null;
    rest.unshift(basename(dir));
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
