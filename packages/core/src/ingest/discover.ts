import { readdirSync } from "node:fs";
import { join, sep } from "node:path";
import type { Agent } from "@tripup/contracts";
import { statOrNull } from "../fs.ts";
import { sourceRoots } from "../paths.ts";
import type { DiscoveredFile } from "./ingest-file.ts";

const PATTERNS: Record<Agent, RegExp> = {
  claude: /\.jsonl$/,
  codex: /\.jsonl(\.zst)?$/,
  antigravity: /\.db$/,
};

/** Every transcript on disk, with the stat fields ingest compares against `source_files`. */
export function discoverSources(home: string): DiscoveredFile[] {
  const roots = sourceRoots(home);
  const files: DiscoveredFile[] = [];
  for (const agent of Object.keys(roots) as Agent[]) {
    for (const root of roots[agent]) {
      let names: string[];
      try {
        names = readdirSync(root, { recursive: true }) as string[];
      } catch {
        continue;
      }
      for (const name of names) {
        if (!PATTERNS[agent].test(name)) continue;
        const path = join(root, name);
        const stat = statOrNull(path);
        if (!stat?.isFile()) continue;
        const subagent = agent === "claude" && path.includes(`${sep}subagents${sep}`);
        // Antigravity commits land in the -wal file first: it is part of the database's fingerprint.
        const wal = agent === "antigravity" ? statOrNull(`${path}-wal`) : null;
        files.push({
          path,
          agent,
          role: subagent ? "subagent" : "main",
          size: stat.size + (wal?.size ?? 0),
          mtimeMs: Math.max(stat.mtimeMs, wal?.mtimeMs ?? 0),
          inode: stat.ino,
        });
      }
    }
  }
  return files;
}
