import { join, sep } from "node:path";
import type { Agent } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { readTextOrNull, statOrNull } from "../fs.ts";
import { sessionRoot } from "../projects/resolve.ts";
import { MAX_DOCUMENT_BYTES } from "../catalog/discover.ts";
import { isBlamablePath, isSecretPath, TrackedFiles } from "./blamable.ts";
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

/**
 * The file an event names, when a correction may blame it: a project file that is blamable and
 * tracked by git (at the session's root, else the main checkout), a global document that is not a
 * secret, or a loaded skill's SKILL.md.
 */
export function fileOfEvent(index: CatalogIndex, place: SessionPlace, tracked: Pick<TrackedFiles, "tracked"> = new TrackedFiles()): FileOfEvent {
  const projectRoot = place.projectId === null ? null : index.projectRoot(place.projectId);
  return (event) => {
    if (event.kind === "skill_load") {
      const doc = index.skillByName(String(event.data.name ?? ""), place)?.skillMd;
      return doc && (doc.scope === "global" || doc.projectId === place.projectId) ? refOfDocument(doc) : null;
    }
    if (!event.path) return null;
    const rel = projectRelPath(index, event.path, place);
    if (rel !== null) return isBlamablePath(rel) && tracked.tracked(rel, [place.root, projectRoot]) ? { label: rel, relPath: rel, documentId: null } : null;
    const doc = index.documentFor(event.path, place);
    return doc?.scope === "global" && !isSecretPath(doc.path) ? refOfDocument(doc) : null;
  };
}

/** Global instruction files each agent loads at session start. */
const GLOBAL_INSTRUCTIONS: Record<Agent, string[]> = {
  claude: [join(".claude", "CLAUDE.md")],
  codex: [join(".codex", "AGENTS.md")],
  antigravity: [],
};

/** The instruction files the agent loaded at session start: the project's root AGENTS.md and CLAUDE.md, and its own global one. */
export function loadedFiles(index: CatalogIndex, place: SessionPlace, agent: Agent | null): FileRef[] {
  const out: FileRef[] = [];
  for (const doc of index.documents) {
    if (doc.kind !== "instructions") continue;
    const project = doc.scope === "project" && doc.projectId === place.projectId && !doc.relPath.includes(sep);
    const global = doc.scope === "global" && agent !== null && GLOBAL_INSTRUCTIONS[agent].includes(doc.relPath);
    if (project || global) out.push(refOfDocument(doc));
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
export function selectLines(lines: string[], file: Pick<CandidateFile, "startLine" | "endLine">, message: string): string[] {
  const first = Math.max(1, file.startLine ?? 1);
  const last = Math.min(lines.length, file.endLine ?? lines.length);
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
 * Shows a file read under a message: from the file as it is on disk now, under the session's root
 * when it still exists, else the main checkout. Null for unreadable, large, or binary files.
 */
export function snippetReader(index: CatalogIndex, place: SessionPlace): ReadSnippet {
  const projectRoot = place.projectId === null ? null : index.projectRoot(place.projectId);
  const documents = new Map(index.documents.map((doc) => [doc.id, doc]));
  const texts = new Map<string, string[] | null>();
  const linesOf = (file: CandidateFile): string[] | null => {
    if (texts.has(file.label)) return texts.get(file.label)!;
    const paths =
      file.documentId !== null
        ? [documents.get(file.documentId)?.path]
        : file.relPath !== null
          ? [place.root, projectRoot].map((root) => (root ? join(root, file.relPath!) : undefined))
          : [];
    let lines: string[] | null = null;
    for (const path of paths) {
      const stat = path ? statOrNull(path) : null;
      if (!path || !stat?.isFile()) continue;
      const text = stat.size > MAX_DOCUMENT_BYTES ? null : readTextOrNull(path);
      lines = text === null || text.includes("\0") ? null : text.split(/\r?\n/);
      break;
    }
    texts.set(file.label, lines);
    return lines;
  };
  return (file, message) => {
    const lines = linesOf(file);
    return lines ? selectLines(lines, file, message) : null;
  };
}
