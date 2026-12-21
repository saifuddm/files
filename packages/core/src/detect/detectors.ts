import { createHash } from "node:crypto";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import type { Agent, DetectorName, ReadEvidence } from "@tripup/contracts";
import type { CatalogIndex, IndexedDocument, SessionPlace, Skill } from "./catalog-index.ts";

/**
 * The deterministic detectors (docs/ARCHITECTURE.md, Detectors): pure functions over one session's
 * events and the catalog. Each has a version; a bump re-detects every session.
 */

export const DETECTOR_VERSIONS: Record<DetectorName | "touches", number> = {
  // 5: file touches include a worktree session's reads of the main checkout; a call's successful read outranks a failed one.
  touches: 5,
  read_past_end: 2,
  missing_file: 3,
  reread_loop: 4,
  // 3: members carry userOnly (manual-only skills); a roll-up of only manual-only skills is not applicable.
  unused_skill: 3,
  // 3: the classify prompt lists the files read before each message and names the one that misled the agent; corrections of mistakes about the codebase count.
  repeated_correction: 3,
  misled_by_file: 1,
};

/** The per-session passes, run together whenever a session is (re)detected. */
export const SESSION_DETECTORS = ["touches", "read_past_end", "missing_file", "reread_loop"] as const;

export interface DetectEvent {
  id: number;
  sourceFileId: number;
  kind: string;
  ts: string;
  path: string | null;
  startLine: number | null;
  endLine: number | null;
  evidence: ReadEvidence | null;
  callId: string | null;
  data: Record<string, unknown>;
}

export interface DetectSession extends SessionPlace {
  id: number;
  agent: Agent;
  /** Ordered by transcript, then time, then id. */
  events: DetectEvent[];
}

export interface FindingDraft {
  detector: DetectorName;
  sessionId: number | null;
  scopeProjectId: number | null;
  subject: string;
  title: string;
  documentId: number | null;
  applicable: boolean;
  eventIds: number[];
  /** First and last event time (scope-level findings: the window). */
  firstTs: string;
  lastTs: string;
  data: Record<string, unknown> | null;
}

export interface Touch {
  eventId: number;
  documentId: number;
  /**
   * The event is about this document itself: a read, search, or edit of its path, or a load of its
   * skill (for a SKILL.md). False when the event only touched the skill: another path in the skill's
   * directory (a missing file, a reference), or a command naming the skill's directory. Only direct
   * reads count as reads of the document (usage, heatmaps, loaded-rule claims).
   */
  direct: boolean;
}

/** A read or edit of any file under the session's root (docs/ARCHITECTURE.md, Detectors: file touches). */
export interface FileTouch {
  eventId: number;
  /** Relative to the session's root, so a worktree's file and the main checkout's are one file. */
  relPath: string;
  kind: "read" | "edit";
}

export interface DetectEnv {
  home: string;
  /** realpath when the path exists, else its nearest existing ancestor's realpath with the rest appended. */
  realpath(path: string): string;
}

/** A trip-up's stable id: detector, scope, and subject. */
export function tripupKey(detector: DetectorName, scopeProjectId: number | null, subject: string): string {
  return createHash("sha256").update(`${detector}\0${scopeProjectId ?? "global"}\0${subject}`).digest("hex").slice(0, 16);
}

/** The read's result says the file is missing or the read failed: nothing was read (READ_SUCCEEDED_SQL in SQL). */
const readFailed = (event: DetectEvent) => event.evidence === "missing" || event.evidence === "error";

/** How many times a reread_loop range must be read in one run. */
export const REREAD_THRESHOLD = 3;

export function detectSession(session: DetectSession, index: CatalogIndex, env: DetectEnv): { touches: Touch[]; fileTouches: FileTouch[]; findings: FindingDraft[] } {
  return {
    touches: touchesOf(session, index, env),
    fileTouches: fileTouchesOf(session, index),
    findings: [...readPastEnd(session, index), ...missingFile(session, index), ...rereadLoop(session, index)],
  };
}

const scopeOf = (doc: IndexedDocument) => (doc.scope === "global" ? null : doc.projectId);

/** Groups per-event hits into one finding per (session, subject). */
function grouped(
  session: DetectSession,
  detector: DetectorName,
  hits: Array<{ event: DetectEvent; doc: IndexedDocument; subject: string; title: string }>,
): FindingDraft[] {
  const bySubject = new Map<string, FindingDraft>();
  for (const hit of hits) {
    const key = `${scopeOf(hit.doc)}\0${hit.subject}`;
    const existing = bySubject.get(key);
    if (existing) {
      existing.eventIds.push(hit.event.id);
      if (hit.event.ts < existing.firstTs) existing.firstTs = hit.event.ts;
      if (hit.event.ts > existing.lastTs) existing.lastTs = hit.event.ts;
      continue;
    }
    bySubject.set(key, {
      detector,
      sessionId: session.id,
      scopeProjectId: scopeOf(hit.doc),
      subject: hit.subject,
      title: hit.title,
      documentId: hit.doc.id,
      applicable: !hit.doc.readOnly,
      eventIds: [hit.event.id],
      firstTs: hit.event.ts,
      lastTs: hit.event.ts,
      data: null,
    });
  }
  return [...bySubject.values()];
}

/** A read of a catalog document that the tool result shows went past its end. */
function readPastEnd(session: DetectSession, index: CatalogIndex): FindingDraft[] {
  const hits = [];
  for (const event of session.events) {
    if (event.kind !== "read" || !event.path) continue;
    const pastEnd = event.evidence === "past_end" || (event.evidence === "empty" && (event.startLine ?? 1) > 1);
    if (!pastEnd) continue;
    const doc = index.documentFor(event.path, session);
    if (doc) hits.push({ event, doc, subject: doc.path, title: `Reads past the end of ${doc.relPath}` });
  }
  return grouped(session, "read_past_end", hits);
}

/**
 * A read of a path inside a skill directory whose tool result says the file does not exist. One
 * trip-up per skill (the stale references usually share one cause); the missing paths are its members.
 */
function missingFile(session: DetectSession, index: CatalogIndex): FindingDraft[] {
  const hits = [];
  for (const event of session.events) {
    if (event.kind !== "read" || event.evidence !== "missing" || !event.path) continue;
    const skill = index.skillFor(event.path, session);
    if (!skill?.skillMd || index.documentFor(event.path, session)) continue;
    const subject = skill.scope === "global" ? skill.dir : (skill.relDir ?? skill.dir);
    hits.push({ event, doc: skill.skillMd, subject, title: `Agents read files in skill ${skill.name} that do not exist`, member: skillSubjectPath(index, skill, event.path, session) });
  }
  const findings = grouped(session, "missing_file", hits);
  for (const finding of findings) {
    const members = hits.filter((hit) => hit.subject === finding.subject).map((hit) => hit.member);
    finding.data = { members: [...new Set(members)].sort() };
  }
  return findings;
}

/** A path in a skill, as the subject of a finding: absolute for global skills, project-relative for project skills. */
function skillSubjectPath(index: CatalogIndex, skill: Skill, path: string, place: SessionPlace): string {
  if (skill.scope === "global" || skill.projectId === null) return path;
  for (const root of [place.root, index.projectRoot(skill.projectId)]) {
    const rel = root ? relative(root, path) : "..";
    if (!rel.startsWith("..") && !isAbsolute(rel)) return rel;
  }
  return path;
}

/**
 * 3+ exact reads of the same range of a catalog document in one transcript with no edit of that
 * file, compaction, or user message between them. Reads whose result failed, and reads whose output
 * is shared (one command reading several files, which reloads context rather than looping on one
 * document) or redirected away from the agent (`cat f > copy`, which also marks it shared), do not count.
 */
function rereadLoop(session: DetectSession, index: CatalogIndex): FindingDraft[] {
  const hits: Array<{ event: DetectEvent; doc: IndexedDocument; subject: string; title: string }> = [];
  let transcript = -1;
  let runs = new Map<string, DetectEvent[]>();
  for (const event of session.events) {
    if (event.sourceFileId !== transcript) {
      transcript = event.sourceFileId;
      runs = new Map();
    }
    if (event.kind === "compaction" || event.kind === "user_message") {
      runs = new Map();
      continue;
    }
    if (event.kind === "edit" && event.path) {
      const doc = index.documentFor(event.path, session);
      if (doc) for (const key of [...runs.keys()]) if (key.startsWith(`${doc.id}:`)) runs.delete(key);
      continue;
    }
    if (event.kind !== "read" || !event.path || event.data.exact !== true || event.data.rangeShared === true) continue;
    if (readFailed(event)) continue;
    const doc = index.documentFor(event.path, session);
    if (!doc) continue;
    const key = `${doc.id}:${event.startLine}:${event.endLine}:${event.data.fromEnd ?? null}:${event.data.whole === true}`;
    const run = runs.get(key) ?? [];
    run.push(event);
    runs.set(key, run);
    if (run.length === REREAD_THRESHOLD) {
      for (const read of run) hits.push({ event: read, doc, subject: doc.path, title: `Re-reads ${doc.relPath} in a loop` });
    } else if (run.length > REREAD_THRESHOLD) {
      hits.push({ event, doc, subject: doc.path, title: `Re-reads ${doc.relPath} in a loop` });
    }
  }
  return grouped(session, "reread_loop", hits);
}

const SKILL_PATH_IN_TEXT = /([^\s'"`=:;|&()<>]*\/)?skills\/([A-Za-z0-9._@-]+)/g;

/**
 * Which catalog documents each tool call touched (docs/ARCHITECTURE.md, Detectors): reads, searches,
 * and edits by path, skill loads and slash commands by name, and commands whose text names a path in
 * a skill directory. One touch per (tool call, document): a shell command is one exec event plus a
 * read or search event per file it parsed, all with the same call id, and counts once, as its
 * direct event when it has one (so it still counts as a read). Events without a call id count alone.
 */
function touchesOf(session: DetectSession, index: CatalogIndex, env: DetectEnv): Touch[] {
  const touches = new Map<string, Touch & { rank: number }>();
  const add = (event: DetectEvent, doc: IndexedDocument | null | undefined, direct: boolean) => {
    if (!doc) return;
    const key = `${event.callId === null ? `event:${event.id}` : `call:${event.callId}`}\0${doc.id}`;
    const existing = touches.get(key);
    // Keep the call's most specific event: a read of the document that read it, else another direct event, else the command.
    const rank = direct ? (event.kind === "read" && !readFailed(event) ? 2 : 1) : 0;
    if (!existing || rank > existing.rank) touches.set(key, { eventId: event.id, documentId: doc.id, direct, rank });
  };
  for (const event of session.events) {
    switch (event.kind) {
      case "read":
      case "search":
      case "edit": {
        if (!event.path) break;
        const doc = index.documentFor(event.path, session);
        if (doc) add(event, doc, true);
        else add(event, index.skillFor(event.path, session)?.skillMd, false);
        break;
      }
      case "skill_load":
        add(event, index.skillByName(String(event.data.name ?? ""), session)?.skillMd, true);
        break;
      case "exec": {
        const command = String(event.data.command ?? "");
        if (!command.includes("skills/")) break;
        const cwd = typeof event.data.cwd === "string" ? event.data.cwd : null;
        for (const match of command.matchAll(SKILL_PATH_IN_TEXT)) {
          const raw = `${match[1] ?? ""}skills/${match[2]}`;
          const expanded = raw.startsWith("~/") ? join(env.home, raw.slice(2)) : raw;
          if (!isAbsolute(expanded) && !cwd) continue;
          const path = env.realpath(isAbsolute(expanded) ? normalize(expanded) : join(cwd!, expanded));
          add(event, index.skillFor(path, session)?.skillMd, false);
        }
        break;
      }
    }
  }
  return [...touches.values()].map(({ rank: _rank, ...touch }) => touch);
}

/**
 * Every file under the session's root (or, from a worktree, under the project's main checkout) the agent
 * read or edited, one touch per (tool call, file):
 * a command that reads a file twice is one read, and a call that reads and edits it is an edit.
 * Reads whose result says the file is missing or failed are left out (nothing was read), and so is
 * anything under `.git`. Searches are left out: their path is usually a directory.
 */
function fileTouchesOf(session: DetectSession, index: CatalogIndex): FileTouch[] {
  if (session.projectId === null || !session.root) return [];
  const touches = new Map<string, FileTouch>();
  for (const event of session.events) {
    if ((event.kind !== "read" && event.kind !== "edit") || !event.path) continue;
    if (event.kind === "read" && readFailed(event)) continue;
    const relPath = index.relToProject(event.path, session);
    if (relPath === null || relPath === ".git" || relPath.startsWith(`.git${sep}`)) continue;
    const key = `${event.callId === null ? `event:${event.id}` : `call:${event.callId}`}\0${relPath}`;
    const existing = touches.get(key);
    if (!existing || (existing.kind === "read" && event.kind === "edit")) touches.set(key, { eventId: event.id, relPath, kind: event.kind });
  }
  return [...touches.values()];
}
