import { join, sep } from "node:path";
import type { Agent } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { readTextOrNull, realpathOrNull } from "../fs.ts";
import { sessionRoot } from "../projects/resolve.ts";
import { isShareableGlobalPath, resolveProjectFile, TrackedFiles } from "./blamable.ts";
import type { CatalogIndex, IndexedDocument, SessionPlace } from "./catalog-index.ts";
import type { CandidateFile, FileOfEvent, FileRef, ReadSnippet } from "./corrections.ts";

/**
 * The files a session's events name, for correction attribution (docs/ARCHITECTURE.md, Detectors:
 * corrections name the file that misled the agent): project files by their path relative to the
 * project, global catalog documents by id. Shared by the classifier and its prompt preview.
 */

export interface SessionPlaceRow {
  project_id: number | null;
  root: string | null;
  cwd: string | null;
  project_via: string | null;
  project_root: string | null;
}

/** Where a session ran; a deleted worktree has no root on record, so it is inferred from the cwd. */
export function placeOfRow(row: SessionPlaceRow): SessionPlace {
  const root = row.project_id === null ? row.root : sessionRoot({ root: row.root, cwd: row.cwd, via: row.project_via }, row.project_root);
  return { projectId: row.project_id, root };
}

export function placeOfSession(db: Db, sessionId: number): SessionPlace & { agent: Agent | null } {
  const row = db
    .prepare(
      `SELECT s.agent, s.project_id, s.root, s.cwd, s.project_via, p.root AS project_root
       FROM sessions s LEFT JOIN projects p ON p.id = s.project_id WHERE s.id = ?`,
    )
    .get(sessionId) as (SessionPlaceRow & { agent: Agent }) | undefined;
  return row ? { ...placeOfRow(row), agent: row.agent } : { projectId: null, root: null, agent: null };
}

/**
 * A path relative to the session's root, else (a worktree session reading the main checkout by its
 * absolute path) to the project's root.
 */
export function projectRelPath(index: CatalogIndex, path: string, place: SessionPlace): string | null {
  const rel = index.relToRoot(path, place);
  if (rel !== null || place.projectId === null) return rel;
  const projectRoot = index.projectRoot(place.projectId);
  return projectRoot && projectRoot !== place.root ? index.relToRoot(path, { projectId: place.projectId, root: projectRoot }) : null;
}

function refOfDocument(doc: IndexedDocument): FileRef {
  return doc.scope === "global" ? { label: `~/${doc.relPath}`, relPath: null, documentId: doc.id } : { label: doc.relPath, relPath: doc.relPath, documentId: null };
}

/** Resolves a session's project files to the canonical file that may be shown (see resolveProjectFile). */
export interface ProjectFiles {
  resolve(relPath: string): string | null;
  /** A global document may be shown. */
  sharesGlobal(doc: IndexedDocument): boolean;
}

export function projectFiles(index: CatalogIndex, place: SessionPlace, tracked: Pick<TrackedFiles, "at"> = new TrackedFiles()): ProjectFiles {
  const projectRoot = place.projectId === null ? null : index.projectRoot(place.projectId);
  const cache = new Map<string, string | null>();
  return {
    resolve(relPath) {
      if (!cache.has(relPath)) cache.set(relPath, resolveProjectFile(relPath, [place.root, projectRoot], tracked));
      return cache.get(relPath)!;
    },
    sharesGlobal: shareableGlobal,
  };
}

/** A global document that may be shown: not a secret or binary, and its path is still itself (no symlink swapped in). */
function shareableGlobal(doc: IndexedDocument): boolean {
  return isShareableGlobalPath(doc.path) && realpathOrNull(doc.path) === doc.path;
}

/** A document as a file the agent had, when it may be shown: project documents through `files`, global ones when shareable. */
function shownRef(doc: IndexedDocument, files: ProjectFiles): FileRef | null {
  if (doc.scope === "global") return files.sharesGlobal(doc) ? refOfDocument(doc) : null;
  return files.resolve(doc.relPath) ? refOfDocument(doc) : null;
}

/**
 * The file an event names, when a correction may blame it: a project file that resolves through
 * `files` (blamable, tracked, inside its root), a shareable global document, or a loaded skill's
 * SKILL.md under the same rules.
 */
export function fileOfEvent(index: CatalogIndex, place: SessionPlace, files: ProjectFiles = projectFiles(index, place)): FileOfEvent {
  return (event) => {
    if (event.kind === "skill_load") {
      const doc = index.skillByName(String(event.data.name ?? ""), place)?.skillMd;
      return doc && (doc.scope === "global" || doc.projectId === place.projectId) ? shownRef(doc, files) : null;
    }
    if (!event.path) return null;
    const rel = projectRelPath(index, event.path, place);
    if (rel !== null) return files.resolve(rel) ? { label: rel, relPath: rel, documentId: null } : null;
    const doc = index.documentFor(event.path, place);
    return doc?.scope === "global" ? shownRef(doc, files) : null;
  };
}

/** Global instruction files each agent loads at session start. */
const GLOBAL_INSTRUCTIONS: Record<Agent, string[]> = {
  claude: [join(".claude", "CLAUDE.md")],
  codex: [join(".codex", "AGENTS.md")],
  antigravity: [],
};

/** The instruction files the agent loaded at session start: the project's root AGENTS.md and CLAUDE.md, and its own global one. */
export function loadedFiles(index: CatalogIndex, place: SessionPlace, agent: Agent | null, files: ProjectFiles = projectFiles(index, place)): FileRef[] {
  const out: FileRef[] = [];
  for (const doc of index.documents) {
    if (doc.kind !== "instructions") continue;
    const project = doc.scope === "project" && doc.projectId === place.projectId && !doc.relPath.includes(sep);
    const global = doc.scope === "global" && agent !== null && GLOBAL_INSTRUCTIONS[agent].includes(doc.relPath);
    const ref = project || global ? shownRef(doc, files) : null;
    if (ref) out.push(ref);
  }
  return out.sort((a, b) => a.label.localeCompare(b.label));
}

const SNIPPET_LINES = 15;
const SNIPPET_LINE_CHARS = 200;
const WINDOW_RADIUS = 2;
const STOPWORDS = new Set(
  (
    "the and not but for you are was its it's our out now why how who can did don isn has had all any one two too yes nah wrong again " +
    "this that these those with when what which where have does doesn don't isn't should would could there their they them then than from into your yours we're here just like also only make made use using used need want"
  ).split(" "),
);

/** Words of a correction worth looking for in a file: 3+ characters (tool names such as npm and git), not stopwords. */
export function messageTokens(message: string): string[] {
  const tokens = new Set<string>();
  for (const raw of message.toLowerCase().split(/[^a-z0-9_$@./-]+/)) {
    const token = raw.replace(/^[./@-]+|[./@-]+$/g, "");
    if (token.length >= 3 && !STOPWORDS.has(token)) tokens.add(token);
  }
  return [...tokens];
}

/**
 * The lines of a read most related to the message, numbered (`12| text`): windows of 5 lines around
 * the lines that share the most words with it, at most 15 lines, in file order; the first lines of the
 * range when none shares a word.
 */
export function selectLines(lines: string[], file: Pick<CandidateFile, "startLine" | "endLine" | "fromEnd">, message: string): string[] {
  // A file ending in a newline splits into a last empty element, which is not a line.
  const count = lines.length > 0 && lines.at(-1) === "" ? lines.length - 1 : lines.length;
  const first = file.fromEnd !== null ? Math.max(1, count - file.fromEnd + 1) : Math.max(1, file.startLine ?? 1);
  const last = Math.min(count, file.fromEnd !== null ? count : (file.endLine ?? count));
  if (last < first) return [];
  const tokens = messageTokens(message);
  const scored: Array<{ line: number; score: number }> = [];
  for (let line = first; line <= last; line++) {
    const text = lines[line - 1]!.toLowerCase();
    const score = tokens.reduce((sum, token) => sum + (text.includes(token) ? 1 : 0), 0);
    if (score > 0) scored.push({ line, score });
  }
  scored.sort((a, b) => b.score - a.score || a.line - b.line);
  const picked = new Set<number>();
  for (const { line } of scored) {
    const window: number[] = [];
    for (let n = Math.max(first, line - WINDOW_RADIUS); n <= Math.min(last, line + WINDOW_RADIUS); n++) if (!picked.has(n)) window.push(n);
    if (picked.size + window.length > SNIPPET_LINES) break;
    for (const n of window) picked.add(n);
  }
  if (picked.size === 0) for (let n = first; n <= Math.min(last, first + 7); n++) picked.add(n);
  return [...picked].sort((a, b) => a - b).map((n) => `${n}| ${lines[n - 1]!.slice(0, SNIPPET_LINE_CHARS)}`);
}

/**
 * Shows a file read under a message: a project file only at the canonical path `files` resolves (the
 * file that was checked), a global document only when shareable. Null for unreadable or binary files,
 * and for reads whose line range is unknown (the lines shown would not be what the agent read).
 */
export function snippetReader(index: CatalogIndex, place: SessionPlace, files: ProjectFiles = projectFiles(index, place)): ReadSnippet {
  const documents = new Map(index.documents.map((doc) => [doc.id, doc]));
  const texts = new Map<string, string[] | null>();
  const linesOf = (file: CandidateFile): string[] | null => {
    if (texts.has(file.label)) return texts.get(file.label)!;
    const doc = file.documentId !== null ? documents.get(file.documentId) : undefined;
    const path = file.relPath !== null ? files.resolve(file.relPath) : doc && doc.scope === "global" && files.sharesGlobal(doc) ? doc.path : null;
    const text = path ? readTextOrNull(path) : null;
    const lines = text === null || text.length > 1 << 20 || text.includes("\0") ? null : text.split(/\r?\n/);
    texts.set(file.label, lines);
    return lines;
  };
  return (file, message) => {
    if (file.rangeUnknown) return null;
    const lines = linesOf(file);
    return lines ? selectLines(lines, file, message) : null;
  };
}
