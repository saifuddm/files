import { basename, extname, isAbsolute, join, relative } from "node:path";
import type { DocumentKind } from "@tripup/contracts";
import { isBlamablePath } from "../detect/blamable.ts";
import { readDirOrEmpty, realpathOrNull, statOrNull } from "../fs.ts";

/** A document file found on disk (docs/ARCHITECTURE.md, Catalog). */
export interface CatalogFile {
  /** Realpath. */
  path: string;
  /** Relative to the project root (project scope) or to the home directory (global scope). */
  relPath: string;
  kind: DocumentKind;
  skillName: string | null;
  /** Realpath of the skill directory. */
  skillDir: string | null;
  readOnly: boolean;
  size: number;
  mtimeMs: number;
}

/** Files larger than this are recorded without reading them. */
export const MAX_DOCUMENT_BYTES = 1 << 20;
const SKILL_SEARCH_DEPTH = 6;
const FILE_DEPTH = 6;
const MAX_FILES_PER_SKILL = 500;
const BINARY_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".mp4", ".mov", ".wasm"]);

interface Root {
  dir: string;
  readOnly: boolean;
  /** Subdirectories of `dir` handled by another root. */
  exclude?: string[];
}

export function globalRoots(home: string): { skillRoots: Root[]; instructionFiles: string[] } {
  return {
    // Writable roots first: a document reachable from several roots keeps the first one's flags.
    skillRoots: [
      { dir: join(home, ".agents", "skills"), readOnly: false },
      { dir: join(home, ".claude", "skills"), readOnly: false, exclude: ["synced"] },
      { dir: join(home, ".codex", "skills"), readOnly: false },
      { dir: join(home, ".gemini", "config", "skills"), readOnly: false },
      { dir: join(home, ".claude", "skills", "synced"), readOnly: true },
      { dir: join(home, ".codex", "skills", ".system"), readOnly: true },
      { dir: join(home, ".claude", "plugins", "cache"), readOnly: true },
      { dir: join(home, ".codex", "plugins", "cache"), readOnly: true },
    ],
    instructionFiles: [join(home, ".claude", "CLAUDE.md"), join(home, ".codex", "AGENTS.md")],
  };
}

export function discoverGlobalDocuments(home: string): CatalogFile[] {
  const { skillRoots, instructionFiles } = globalRoots(home);
  return collect(home, instructionFiles, skillRoots);
}

/** Directories inside a project whose files are project documents, for the watcher. */
export const PROJECT_SKILL_DIRS = [join(".claude", "skills"), join(".agents", "skills")];
const PROJECT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"];

/**
 * A project's documents: its instruction files, its skills, and `repoFiles`, the project-relative
 * paths of other files Tripup keeps versions of (kind `repo_file`: a file a fix was generated for). A
 * path that is not blamable (binary, generated, a secret) or that resolves outside the project (a
 * symlink) is left out.
 */
export function discoverProjectDocuments(root: string, repoFiles: readonly string[] = []): CatalogFile[] {
  return collect(
    root,
    PROJECT_INSTRUCTION_FILES.map((name) => join(root, name)),
    PROJECT_SKILL_DIRS.map((dir) => ({ dir: join(root, dir), readOnly: false })),
    repoFiles.filter(isBlamablePath).map((relPath) => join(root, relPath)),
  );
}

function collect(base: string, instructionFiles: string[], skillRoots: Root[], repoFiles: string[] = []): CatalogFile[] {
  const seen = new Set<string>();
  const out: CatalogFile[] = [];
  const realBase = realpathOrNull(base) ?? base;
  const add = (file: string, kind: DocumentKind, skillDir: string | null, readOnly: boolean) => {
    const real = realpathOrNull(file);
    const stat = real ? statOrNull(real) : null;
    if (!real || !stat?.isFile() || seen.has(real)) return;
    seen.add(real);
    const rel = relative(realBase, real);
    out.push({
      path: real,
      relPath: rel.startsWith("..") || isAbsolute(rel) ? relative(base, file) : rel,
      kind,
      skillName: skillDir ? basename(skillDir) : null,
      skillDir,
      readOnly,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  };
  for (const file of instructionFiles) add(file, "instructions", null, false);
  for (const root of skillRoots) {
    for (const skillDir of findSkillDirs(root)) {
      for (const file of listFiles(skillDir)) add(file, "skill_file", skillDir, root.readOnly);
    }
  }
  // Last, so a blamed AGENTS.md or skill file keeps its own kind. A symlink out of the project is never a project document.
  // The resolved file is what gets read: its own path in the project, not the alias, must be blamable.
  for (const file of repoFiles) {
    const real = realpathOrNull(file);
    const rel = real ? relative(realBase, real) : "..";
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && isBlamablePath(rel)) add(file, "repo_file", null, false);
  }
  return out;
}

/** Directories containing a SKILL.md under the root (symlinks followed, dot dirs and node_modules skipped). */
function findSkillDirs(root: Root): string[] {
  const found: string[] = [];
  const visited = new Set<string>();
  const exclude = new Set((root.exclude ?? []).map((name) => join(root.dir, name)));
  const visit = (dir: string, depth: number) => {
    const real = realpathOrNull(dir);
    if (!real || visited.has(real) || exclude.has(dir)) return;
    visited.add(real);
    const entries = readDirOrEmpty(dir).sort();
    if (entries.includes("SKILL.md") && depth > 0) {
      found.push(real);
      return;
    }
    if (depth >= SKILL_SEARCH_DEPTH) return;
    for (const name of entries) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const child = join(dir, name);
      if (statOrNull(child)?.isDirectory()) visit(child, depth + 1);
    }
  };
  visit(root.dir, 0);
  return found;
}

function listFiles(skillDir: string): string[] {
  const files: string[] = [];
  const visit = (dir: string, depth: number) => {
    for (const name of readDirOrEmpty(dir).sort()) {
      if (files.length >= MAX_FILES_PER_SKILL) return;
      if (name.startsWith(".") || name === "node_modules") continue;
      const path = join(dir, name);
      const stat = statOrNull(path);
      if (stat?.isDirectory() && depth < FILE_DEPTH) visit(path, depth + 1);
      else if (stat?.isFile() && !BINARY_EXTENSIONS.has(extname(name).toLowerCase())) files.push(path);
    }
  };
  visit(skillDir, 0);
  return files;
}
