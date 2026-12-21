import { z } from "zod";

export const DocumentScope = z.enum(["global", "project"]);
export type DocumentScope = z.infer<typeof DocumentScope>;

/** instructions: AGENTS.md / CLAUDE.md; skill_file: any file inside a skill directory; repo_file: another project file a correction blamed. */
export const DocumentKind = z.enum(["instructions", "skill_file", "repo_file"]);
export type DocumentKind = z.infer<typeof DocumentKind>;

export const Section = z.object({
  idx: z.number().int().nonnegative(),
  level: z.number().int().min(1).max(6),
  title: z.string(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
export type Section = z.infer<typeof Section>;

export const Document = z.object({
  id: z.number().int(),
  scope: DocumentScope,
  projectId: z.number().int().nullable(),
  /** Realpath of the document (for project documents: in the project's main checkout). */
  path: z.string(),
  /** Path relative to the project root (project scope) or to the skill dir's parent (global skills). */
  relPath: z.string(),
  kind: DocumentKind,
  skillName: z.string().nullable(),
  skillDir: z.string().nullable(),
  /** Plugin caches and synced skills: findings are shown, fixes are never applied. */
  readOnly: z.boolean(),
  currentHash: z.string().nullable(),
  firstObservedAt: z.string(),
  goneAt: z.string().nullable(),
});
export type Document = z.infer<typeof Document>;

export const DocumentVersion = z.object({
  id: z.number().int(),
  documentId: z.number().int(),
  hash: z.string(),
  lineCount: z.number().int().nonnegative(),
  byteSize: z.number().int().nonnegative(),
  /** When Tripup first saw this content; earlier events have no known version. */
  firstObservedAt: z.string(),
});
export type DocumentVersion = z.infer<typeof DocumentVersion>;

export const SessionDocument = z.object({
  sessionId: z.number().int(),
  documentId: z.number().int(),
  /** null: the document did not exist at the session's root. */
  hash: z.string().nullable(),
  capturedAt: z.string(),
});
export type SessionDocument = z.infer<typeof SessionDocument>;

/** What a repository file is, from its path alone (docs/ARCHITECTURE.md, Detectors: file touches). */
export const FileKind = z.enum(["code", "test", "docs", "config", "instructions", "skill"]);
export type FileKind = z.infer<typeof FileKind>;

const INSTRUCTION_NAMES = new Set(["agents.md", "claude.md", "gemini.md"]);
const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "specs", "e2e"]);
const DOC_EXTENSIONS = new Set(["md", "mdx", "rst", "txt", "adoc"]);
const CONFIG_EXTENSIONS = new Set(["json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "cfg", "conf", "lock", "env", "plist", "xcconfig"]);
const CONFIG_NAMES = new Set(["dockerfile", "makefile", "justfile", "procfile", "gemfile", "podfile", "brewfile", "cargo.lock", "go.mod", "go.sum"]);

/** The kind of a file, by its project-relative (or `~/`) path; `/` or the platform separator. */
export function fileKind(relPath: string): FileKind {
  const parts = relPath.split(/[\\/]/).filter(Boolean);
  const name = (parts.at(-1) ?? "").toLowerCase();
  const dirs = parts.slice(0, -1).map((part) => part.toLowerCase());
  if (dirs.includes("skills")) return "skill";
  if (INSTRUCTION_NAMES.has(name)) return "instructions";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : "";
  const stem = dot > 0 ? name.slice(0, dot) : name;
  if (/[._-](test|spec)$/.test(stem) || /^test_/.test(stem)) return "test";
  // A Markdown spec or a README under a test directory is documentation, not a test.
  if (DOC_EXTENSIONS.has(ext) || dirs[0] === "docs" || dirs[0] === "doc") return "docs";
  if (dirs.some((dir) => TEST_DIRS.has(dir))) return "test";
  if (CONFIG_NAMES.has(name) || CONFIG_EXTENSIONS.has(ext) || name.startsWith(".") || /^(.+\.)?config\.[cm]?[jt]s$/.test(name)) return "config";
  return "code";
}
