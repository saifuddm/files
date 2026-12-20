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
        files.push({ path, agent, role: subagent ? "subagent" : "main", size: stat.size, mtimeMs: stat.mtimeMs, inode: stat.ino });
      }
    }
  }
  return files;
}
