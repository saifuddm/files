import { fileKind, UNUSED_SKILL_GROUPS, unusedSkillGroupHeading, type Agent, type Blame, type DetectorName, type EvidenceItem, type ProjectCount, type Scope, type ScopeSummary, type Tripup, type TripupDetail, type TripupDocument } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { basename } from "node:path";
import { readTextOrNull } from "../fs.ts";
import { resolveProjectFile, sharedTrackedFiles } from "../detect/blamable.ts";
import { missingLinks } from "./missing-links.ts";
import { ruleTokens } from "../detect/corrections.ts";
import { UNUSED_SKILL_WINDOW_DAYS, UNUSED_SKILLS_SUBJECT, type UnusedSkillMember } from "../detect/unused-skill.ts";
import { VERSION_SEEN_SQL } from "./versions.ts";

/**
 * Trip-ups, computed from findings by query (docs/ARCHITECTURE.md, Detectors): counts, first and
 * last seen, agents, and the per-project breakdown are never stored.
 */

export const MAX_EVIDENCE = 10;

const EXPLANATIONS: Record<DetectorName, string> = {
  read_past_end:
    "The agent asked for lines past the end of this document and got nothing back (the tool result says so). It is following a line number or range that no longer exists, usually from a reference elsewhere or from an older version.",
  missing_file:
    "The agent tried to read files inside this skill and the tool result said they do not exist.",
  reread_loop:
    "The agent read the same range of this document three or more times in one transcript, with no edit to it, no compaction, and no new user message in between. It is not keeping what it read.",
  unused_skill:
    "These skills were installed for the whole window and no session in their scope loaded them, ran them, or read a file in them, although enough sessions ran there to expect it. Their descriptions may not match how you ask for them.",
  repeated_correction:
    "You corrected agents with the same rule in two or more sessions, and no file they read was to blame. The rule is not in what the agents load, or it is there and not followed.",
  misled_by_file:
    "You corrected agents right after they read this file, and the mistake traces back to it: something in it is wrong, stale, ambiguous, or misleading, and the agent followed it. Correcting the file (a stale paragraph, a misleading comment, name, or example, a wrong test expectation) stops the next agent from making the same mistake.",
};

export function scopeFilter(scope: Scope | null, column = "f.scope_project_id"): { sql: string; params: Array<number> } {
  if (!scope) return { sql: "1", params: [] };
  return scope.kind === "global" ? { sql: `${column} IS NULL`, params: [] } : { sql: `${column} = ?`, params: [scope.projectId] };
}

interface TripupRow {
  tripup_key: string;
  detector: DetectorName;
  scope_project_id: number | null;
  subject: string;
  title: string;
  document_id: number | null;
  applicable: number;
  findings: number;
  sessions: number;
  first_seen: string;
  last_seen: string;
  agents: string | null;
}

export function listTripups(db: Db, scope: Scope | null, key: string | null = null): Tripup[] {
  const filter = scopeFilter(scope);
  const rows = db
    .prepare(
      `SELECT f.tripup_key, f.detector, f.scope_project_id, f.subject, max(f.title) AS title, max(f.document_id) AS document_id,
         min(f.applicable) AS applicable, count(*) AS findings, count(DISTINCT f.session_id) AS sessions,
         min(f.first_ts) AS first_seen, max(f.last_ts) AS last_seen, group_concat(DISTINCT s.agent) AS agents
       FROM findings f LEFT JOIN sessions s ON s.id = f.session_id
       WHERE ${filter.sql} ${key === null ? "" : "AND f.tripup_key = ?"}
       GROUP BY f.tripup_key ORDER BY sessions DESC, last_seen DESC`,
    )
    .all(...filter.params, ...(key === null ? [] : [key])) as unknown as TripupRow[];
  if (rows.length === 0) return [];
  const documents = documentsById(db, rows.map((row) => row.document_id).filter((id): id is number => id !== null));
  const projects = projectBreakdown(db, key);
  const projectFile = projectFileLookup(db);
  return rows.map((row) => {
    const misled = row.detector === "misled_by_file";
    // A blamed project file is resolved now: it joins the catalog only when a fix is generated, and it may change or go away.
    const file = misled && row.scope_project_id !== null ? projectFile(row.scope_project_id, row.subject) : null;
    const document = file ? file.document : row.document_id === null ? null : (documents.get(row.document_id) ?? null);
    const applicable = file ? file.exists && !(document?.readOnly ?? false) : row.applicable === 1 && !(document?.readOnly ?? false);
    // A scope's own roll-up is only unfixable when every member is manual-only; anything else unfixable is read-only.
    const ownRollup = row.detector === "unused_skill" && row.subject === UNUSED_SKILLS_SUBJECT;
    return {
      key: row.tripup_key,
      detector: row.detector,
      scope: row.scope_project_id === null ? { kind: "global" } : { kind: "project", projectId: row.scope_project_id },
      subject: row.subject,
      title: row.title,
      document,
      sessions: row.sessions,
      findings: row.findings,
      firstSeen: row.first_seen,
      lastSeen: row.last_seen,
      agents: row.agents ? (row.agents.split(",").sort() as Agent[]) : [],
      applicable,
      noFixReason: applicable ? null : ownRollup ? "manual_only" : file && !file.exists ? "not_found" : "read_only",
      projects: projects.get(row.tripup_key) ?? [],
      fileKind: misled ? fileKind(row.scope_project_id === null ? (document ? `~/${document.relPath}` : row.subject) : row.subject) : null,
    };
  });
}

export function getTripup(db: Db, key: string): TripupDetail | null {
  const tripup = listTripups(db, null, key)[0];
  if (!tripup) return null;
  const findings = db.prepare("SELECT session_id, event_ids, data FROM findings WHERE tripup_key = ? ORDER BY last_ts DESC").all(key) as Array<{
    session_id: number | null;
    event_ids: string;
    data: string | null;
  }>;
  const eventIds = [...new Set(findings.flatMap((f) => JSON.parse(f.event_ids) as number[]))];
  const data = findings.map((f) => (f.data ? JSON.parse(f.data) : {}) as { members?: string[]; skills?: UnusedSkillMember[] });
  const members = [...new Set(data.flatMap((d) => d.members ?? []))];
  const manualOnlyMembers = [...new Set(data.flatMap((d) => (d.skills ?? []).filter((s) => s.userOnly).map((s) => s.member)))];
  const ownRollup = tripup.detector === "unused_skill" && tripup.subject === UNUSED_SKILLS_SUBJECT;
  return {
    ...tripup,
    explanation:
      tripup.detector === "missing_file"
        ? missingFileExplanation(db, tripup.document?.id ?? null, members)
        : ownRollup
          ? unusedSkillsExplanation(members.length - manualOnlyMembers.length, manualOnlyMembers.length)
          : EXPLANATIONS[tripup.detector],
    evidence: evidence(db, eventIds),
    ruleLoadedIn: tripup.detector === "repeated_correction" ? ruleLoadedIn(db, key, tripup.subject) : [],
    members,
    manualOnlyMembers,
    fixPerMember: ownRollup && tripup.applicable && manualOnlyMembers.length < members.length,
    blames:
      tripup.detector === "misled_by_file"
        ? tripup.scope.kind === "project"
          ? blames(db, "s.project_id = ? AND c.source_rel = ?", [tripup.scope.projectId, tripup.subject])
          : blames(db, "gd.path = ?", [tripup.subject])
        : tripup.detector === "repeated_correction" && eventIds.length > 0
          ? blames(db, `e.id IN (${eventIds.map(() => "?").join(",")}) AND (c.source_rel IS NOT NULL OR gd.id IS NOT NULL)`, eventIds)
          : [],
  };
}

/**
 * A blamed project file as it is now: its catalog document (present once a fix was generated for it),
 * and whether it exists in the project's main checkout as a blamable file, so a fix can change it.
 */
function projectFileLookup(db: Db): (projectId: number, relPath: string) => { document: TripupDocument | null; exists: boolean } {
  const roots = new Map((db.prepare("SELECT id, root FROM projects").all() as Array<{ id: number; root: string }>).map((p) => [p.id, p.root]));
  const find = db.prepare("SELECT id, path, rel_path, skill_name, read_only FROM documents WHERE scope = 'project' AND project_id = ? AND rel_path = ? AND gone_at IS NULL");
  return (projectId, relPath) => {
    const row = find.get(projectId, relPath) as { id: number; path: string; rel_path: string; skill_name: string | null; read_only: number } | undefined;
    const document = row ? { id: row.id, path: row.path, relPath: row.rel_path, skillName: row.skill_name, readOnly: row.read_only === 1 } : null;
    const root = roots.get(projectId);
    // The same check as fix targets: tracked, blamable, and resolving inside the main checkout.
    const exists = root !== undefined && resolveProjectFile(relPath, [root], sharedTrackedFiles) !== null;
    return { document, exists };
  };
}

const MAX_BLAMES = 20;

/** Corrections that blamed a file, newest first; `where` filters over c (corrections), s (sessions), e (the message event), gd (a blamed global document). */
function blames(db: Db, where: string, params: Array<string | number>): Blame[] {
  const rows = db
    .prepare(
      `SELECT s.id AS session_id, s.agent, e.ts, e.data, c.rule, c.source_why, c.source_lines, c.source_quote, c.source_rel, gd.rel_path AS global_rel
       FROM corrections c
       JOIN sessions s ON s.id = c.session_id JOIN events e ON e.dedupe_key = c.message_key
       LEFT JOIN documents gd ON gd.id = c.source_document_id
       WHERE ${where} ORDER BY e.ts DESC LIMIT ${MAX_BLAMES}`,
    )
    .all(...params) as Array<{
    session_id: number;
    agent: Agent;
    ts: string;
    data: string;
    rule: string;
    source_why: string | null;
    source_lines: string | null;
    source_quote: string | null;
    source_rel: string | null;
    global_rel: string | null;
  }>;
  return rows.map((row) => ({
    file: row.source_rel ?? `~/${row.global_rel}`,
    sessionId: row.session_id,
    agent: row.agent,
    ts: row.ts,
    rule: row.rule,
    why: row.source_why ?? "",
    message: String((JSON.parse(row.data) as { text?: unknown }).text ?? "").slice(0, 400),
    linesRead: row.source_lines,
    quote: row.source_quote,
  }));
}

/** A scope's own unused skills, in two groups: agents could load these but didn't (fixable), and manual-only (no fix). */
function unusedSkillsExplanation(loadable: number, manual: number): string {
  const parts = [
    "These skills were installed for the whole window and no session in their scope loaded them, ran them, or read a file in them, although enough sessions ran there to expect it.",
  ];
  if (loadable > 0) {
    parts.push(
      `${unusedSkillGroupHeading(UNUSED_SKILL_GROUPS.agentLoadable, loadable)}: ${loadable === 1 ? "its description" : "their descriptions"} may not match how you ask for ${loadable === 1 ? "it" : "them"}; each is fixed on its own.`,
    );
  }
  if (manual > 0) parts.push(`${unusedSkillGroupHeading(UNUSED_SKILL_GROUPS.manualOnly, manual)} There is no fix for ${manual === 1 ? "it" : "them"} here.`);
  return parts.join(" ");
}

/** missing_file: whether the skill links to the missing files (a stale link to fix) or agents guessed them (add an index). */
function missingFileExplanation(db: Db, skillDocumentId: number | null, members: string[]): string {
  const { linked, guessed, inSkill } = missingLinks(db, skillDocumentId, members);
  // Paths in the skill, not file names: `references/x.md` is missing while `x.md` may exist.
  const list = (paths: string[]) => paths.map((p) => inSkill.get(p) ?? p).join(", ");
  const parts = [EXPLANATIONS.missing_file];
  if (linked.length > 0) parts.push(`The skill links to ${list(linked)} (one of its files names ${linked.length === 1 ? "it" : "them"}), so the link is stale: point it at the right file or remove it.`);
  if (guessed.length > 0) {
    parts.push(
      `Nothing in the skill names ${list(guessed)}: the agent guessed ${guessed.length === 1 ? "that path" : "those paths"}. Editing links will not help; a short list of the skill's files in SKILL.md would.`,
    );
  }
  return parts.join(" ");
}

/**
 * One member of a scope's unused-skill roll-up, as a trip-up of its own: the fix prompt, the
 * proposal's subject document, and the follow-up are about that skill alone. Null when the trip-up
 * is not fixed per member or `member` is not one of its members.
 */
export function tripupForMember(db: Db, tripup: TripupDetail, member: string): TripupDetail | null {
  if (!tripup.fixPerMember || tripup.manualOnlyMembers.includes(member)) return null;
  const row = db.prepare("SELECT data FROM findings WHERE tripup_key = ? AND data IS NOT NULL LIMIT 1").get(tripup.key) as { data: string } | undefined;
  const data = (row ? JSON.parse(row.data) : {}) as { skills?: UnusedSkillMember[]; sessions?: number };
  const skill = data.skills?.find((s) => s.member === member);
  if (!skill) return null;
  const document = documentsById(db, [skill.documentId]).get(skill.documentId) ?? null;
  return {
    ...tripup,
    title: `Skill ${skill.name} unused in ${data.sessions ?? 0} sessions over ${UNUSED_SKILL_WINDOW_DAYS} days`,
    explanation:
      "This skill was installed for the whole window and no session in its scope loaded it, ran it, or read a file in it, although enough sessions ran there to expect it. Its description may not match how you ask for it.",
    document,
    members: [member],
    manualOnlyMembers: [],
    fixPerMember: false,
  };
}

function documentsById(db: Db, ids: number[]): Map<number, TripupDocument> {
  if (ids.length === 0) return new Map();
  const rows = db
    .prepare(`SELECT id, path, rel_path, skill_name, read_only FROM documents WHERE id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids) as Array<{ id: number; path: string; rel_path: string; skill_name: string | null; read_only: number }>;
  return new Map(rows.map((row) => [row.id, { id: row.id, path: row.path, relPath: row.rel_path, skillName: row.skill_name, readOnly: row.read_only === 1 }]));
}

function projectBreakdown(db: Db, key: string | null): Map<string, ProjectCount[]> {
  const rows = db
    .prepare(
      `SELECT f.tripup_key, s.project_id, p.name, count(DISTINCT f.session_id) AS sessions, count(*) AS findings
       FROM findings f JOIN sessions s ON s.id = f.session_id LEFT JOIN projects p ON p.id = s.project_id
       ${key === null ? "" : "WHERE f.tripup_key = ?"}
       GROUP BY f.tripup_key, s.project_id ORDER BY sessions DESC`,
    )
    .all(...(key === null ? [] : [key])) as Array<{ tripup_key: string; project_id: number | null; name: string | null; sessions: number; findings: number }>;
  const out = new Map<string, ProjectCount[]>();
  for (const row of rows) {
    const list = out.get(row.tripup_key) ?? [];
    list.push({ projectId: row.project_id, name: row.name, sessions: row.sessions, findings: row.findings });
    out.set(row.tripup_key, list);
  }
  return out;
}

/** Up to 10 events, newest first, with the action that produced them and what the result showed. */
const MAX_COMMAND_CHARS = 400;

/**
 * The part of a command to show as evidence: the line that names the event's path (by path or file
 * name), else the last line, since a long script's first characters rarely show what failed. Lines
 * left out are marked with "…".
 */
export function commandExcerpt(command: string, path: string | null): string {
  const lines = command.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return "";
  const names = path ? [path, basename(path)] : [];
  let at = names.length > 0 ? lines.findIndex((line) => names.some((name) => line.includes(name))) : -1;
  if (at < 0) at = lines.length - 1;
  let line = lines[at]!;
  if (line.length > MAX_COMMAND_CHARS) {
    // Keep the path in view.
    const hit = Math.max(0, ...names.map((name) => line.indexOf(name)));
    const start = Math.max(0, Math.min(hit - MAX_COMMAND_CHARS / 4, line.length - MAX_COMMAND_CHARS));
    line = `${start > 0 ? "…" : ""}${line.slice(start, start + MAX_COMMAND_CHARS)}${start + MAX_COMMAND_CHARS < line.length ? "…" : ""}`;
  }
  return `${at > 0 ? "… " : ""}${line}${at < lines.length - 1 ? " …" : ""}`;
}

export function evidence(db: Db, eventIds: number[]): EvidenceItem[] {
  if (eventIds.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT e.id, e.session_id, s.agent, s.project_id, e.ts, e.kind, e.path, e.start_line, e.end_line, e.tool, e.call_id, e.data,
         e.result_lines, e.result_evidence, e.result_excerpt,
         (SELECT json_extract(x.data, '$.command') FROM events x WHERE x.call_id = e.call_id AND x.kind = 'exec' LIMIT 1) AS command
       FROM events e JOIN sessions s ON s.id = e.session_id
       WHERE e.id IN (${eventIds.map(() => "?").join(",")}) ORDER BY e.ts DESC LIMIT ${MAX_EVIDENCE}`,
    )
    .all(...eventIds) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const data = JSON.parse(row.data as string) as Record<string, unknown>;
    const range = row.start_line ? ` lines ${row.start_line}–${row.end_line ?? "end"}` : "";
    const action =
      row.kind === "user_message"
        ? "User wrote"
        : typeof row.command === "string"
          ? `$ ${commandExcerpt(row.command, row.path as string | null)}`
          : `${row.tool ?? row.kind} ${row.path ?? ""}${range}`.trim();
    const excerpt =
      row.kind === "user_message"
        ? String(data.text ?? "").slice(0, 400)
        : ((row.result_excerpt as string | null) ??
          (row.result_evidence === "empty" ? "(no output)" : row.result_lines !== null ? `${row.result_lines} lines returned` : null));
    return {
      eventId: row.id as number,
      sessionId: row.session_id as number,
      agent: row.agent as Agent,
      projectId: row.project_id as number | null,
      ts: row.ts as string,
      kind: row.kind as string,
      path: row.path as string | null,
      startLine: row.start_line as number | null,
      endLine: row.end_line as number | null,
      action,
      excerpt,
    };
  });
}

/**
 * Lines of documents the corrected sessions loaded that already state most of the rule. Only direct
 * reads and loads count, and only of the version on disk now (the text the lines come from).
 */
function ruleLoadedIn(db: Db, key: string, rule: string): TripupDetail["ruleLoadedIn"] {
  const tokens = ruleTokens(rule);
  if (tokens.size === 0) return [];
  const docs = db
    .prepare(
      `SELECT DISTINCT d.id, d.path FROM findings f JOIN document_touches t ON t.session_id = f.session_id
       JOIN events e ON e.id = t.event_id JOIN documents d ON d.id = t.document_id
       WHERE f.tripup_key = ? AND d.gone_at IS NULL AND t.direct = 1 AND ${VERSION_SEEN_SQL} = d.current_hash`,
    )
    .all(key) as Array<{ id: number; path: string }>;
  const found: TripupDetail["ruleLoadedIn"] = [];
  for (const doc of docs) {
    const lines = (readTextOrNull(doc.path) ?? "").split("\n");
    lines.forEach((text, i) => {
      const lineTokens = ruleTokens(text);
      let shared = 0;
      for (const token of tokens) if (lineTokens.has(token)) shared++;
      if (shared / tokens.size >= 0.6) found.push({ documentId: doc.id, path: doc.path, line: i + 1, text: text.trim().slice(0, 300) });
    });
  }
  return found.slice(0, 10);
}

/** Global skills first, then projects by session count. */
export function listScopes(db: Db): ScopeSummary[] {
  const tripups = new Map(
    (db.prepare("SELECT scope_project_id, count(DISTINCT tripup_key) AS n FROM findings GROUP BY scope_project_id").all() as Array<{ scope_project_id: number | null; n: number }>).map(
      (row) => [row.scope_project_id, row.n],
    ),
  );
  const documents = new Map(
    (db.prepare("SELECT project_id, count(*) AS n FROM documents WHERE gone_at IS NULL GROUP BY project_id").all() as Array<{ project_id: number | null; n: number }>).map(
      (row) => [row.project_id, row.n],
    ),
  );
  const totalSessions = (db.prepare("SELECT count(*) AS n FROM sessions WHERE project_status != 'ignored'").get() as { n: number }).n;
  const projects = db
    .prepare(
      `SELECT p.id, p.name, p.root, (SELECT count(*) FROM sessions s WHERE s.project_id = p.id) AS sessions FROM projects p ORDER BY sessions DESC, p.name`,
    )
    .all() as Array<{ id: number; name: string; root: string; sessions: number }>;
  return [
    { scope: { kind: "global" }, key: "global", label: "Global skills", root: null, sessions: totalSessions, tripups: tripups.get(null) ?? 0, documents: documents.get(null) ?? 0 },
    ...projects.map((p) => ({
      scope: { kind: "project" as const, projectId: p.id },
      key: `project:${p.id}`,
      label: p.name,
      root: p.root,
      sessions: p.sessions,
      tripups: tripups.get(p.id) ?? 0,
      documents: documents.get(p.id) ?? 0,
    })),
  ];
}
