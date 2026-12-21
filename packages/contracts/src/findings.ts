import { z } from "zod";
import { Agent } from "./sources.ts";
import { FileKind } from "./catalog.ts";
import { Scope } from "./scopes.ts";

export const DetectorName = z.enum([
  "read_past_end",
  "missing_file",
  "reread_loop",
  "unused_skill",
  "repeated_correction",
  "misled_by_file",
]);
export type DetectorName = z.infer<typeof DetectorName>;

export const Finding = z.object({
  id: z.number().int(),
  /** null for scope-level detectors (unused_skill). */
  sessionId: z.number().int().nullable(),
  detector: DetectorName,
  detectorVersion: z.number().int(),
  /** What the finding is about: a document path, a missing path, a skill or plugin, or a correction rule. */
  subject: z.string(),
  documentId: z.number().int().nullable(),
  eventIds: z.array(z.number().int()),
});
export type Finding = z.infer<typeof Finding>;

/** The catalog document a trip-up is about (the fix target for document detectors). */
export const TripupDocument = z.object({
  id: z.number().int(),
  path: z.string(),
  relPath: z.string(),
  skillName: z.string().nullable(),
  readOnly: z.boolean(),
});
export type TripupDocument = z.infer<typeof TripupDocument>;

export const ProjectCount = z.object({
  projectId: z.number().int().nullable(),
  /** null for sessions with no project (unassigned). */
  name: z.string().nullable(),
  sessions: z.number().int(),
  findings: z.number().int(),
});
export type ProjectCount = z.infer<typeof ProjectCount>;

/** Why a trip-up has no fix: see Tripup.noFixReason. */
export const NoFixReason = z.enum(["read_only", "manual_only", "not_found"]);
export type NoFixReason = z.infer<typeof NoFixReason>;

/** Trip-ups group findings by (detector, scope, subject); every aggregate is computed by query. */
export const Tripup = z.object({
  /** Stable id: a hash of detector, scope, and subject. */
  key: z.string(),
  detector: DetectorName,
  scope: Scope,
  subject: z.string(),
  /** One line for lists. */
  title: z.string(),
  document: TripupDocument.nullable(),
  sessions: z.number().int(),
  findings: z.number().int(),
  firstSeen: z.string(),
  lastSeen: z.string(),
  agents: z.array(Agent),
  /** A fix can be generated and applied (false for read-only documents, plugin roll-ups, and all-manual-only roll-ups; see noFixReason). */
  applicable: z.boolean(),
  /**
   * Why a trip-up has no fix (null when applicable): `read_only`, its document or skills are read-only to
   * Tripup (plugin caches, skills synced from claude.ai, Codex system skills); `manual_only`, a roll-up of
   * the user's own skills where every skill is manual-only (`disable-model-invocation: true`); `not_found`, a
   * misled_by_file trip-up whose file is not in the project's main checkout (deleted, renamed, only in a
   * worktree) or not read by a scan yet.
   */
  noFixReason: NoFixReason.nullable(),
  /** Global trip-ups: where it happens, by project. Project trip-ups: one entry. */
  projects: z.array(ProjectCount),
  /** misled_by_file: the kind of the blamed file (code, test, docs, …); null for other detectors. */
  fileKind: FileKind.nullable(),
});
export type Tripup = z.infer<typeof Tripup>;

/** A correction that blamed a file, with what the agent read and why it misled it. */
export const Blame = z.object({
  /** The blamed file: project-relative, or `~/…` for a global document. */
  file: z.string(),
  sessionId: z.number().int(),
  agent: Agent,
  ts: z.string(),
  /** The rule the classifier wrote for the correction. */
  rule: z.string(),
  /** Why the classifier blames this file. */
  why: z.string(),
  /** What the user typed (first 400 characters). */
  message: z.string(),
  /** The lines the agent read, as "12-40"; "loaded" for an instruction file loaded at session start; null for the whole file. */
  linesRead: z.string().nullable(),
  /** The text in the file that misled the agent, as the classifier quoted it from the file. */
  quote: z.string().nullable(),
});
export type Blame = z.infer<typeof Blame>;

/** One piece of evidence: an event and what the log shows about it. */
export const EvidenceItem = z.object({
  eventId: z.number().int(),
  sessionId: z.number().int(),
  agent: Agent,
  projectId: z.number().int().nullable(),
  ts: z.string(),
  kind: z.string(),
  path: z.string().nullable(),
  startLine: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
  /** How the agent did it: the shell command, the tool call, or the user's message. */
  action: z.string(),
  /** What the tool result (or message) showed, trimmed. */
  excerpt: z.string().nullable(),
});
export type EvidenceItem = z.infer<typeof EvidenceItem>;

export const TripupDetail = Tripup.extend({
  /** What the detector saw, in plain words. */
  explanation: z.string(),
  /** Up to 10 events, newest first. */
  evidence: z.array(EvidenceItem),
  /** repeated_correction: catalog documents the sessions loaded that already state the rule. */
  ruleLoadedIn: z.array(z.object({ documentId: z.number().int(), path: z.string(), line: z.number().int(), text: z.string() })),
  /**
   * unused_skill roll-ups: the skills with no touch (for a scope's own skills, each skill's directory:
   * absolute for global skills, relative to the project root for project skills; for plugin roll-ups,
   * skill names); missing_file: the missing paths.
   */
  members: z.array(z.string()),
  /**
   * unused_skill roll-ups of a scope's own skills: the members that are manual-only (their SKILL.md
   * sets `disable-model-invocation: true`). Agents never load them on their own, so they have no fix.
   */
  manualOnlyMembers: z.array(z.string()),
  /**
   * Each member is fixed on its own: pass `member` to fix-prompt and fix generation (unused_skill
   * roll-ups of writable skills with at least one member that is not manual-only; see fixableMembers).
   */
  fixPerMember: z.boolean(),
  /** misled_by_file: the corrections that blamed the file; repeated_correction: its corrections that blamed a file. Newest first, up to 20. */
  blames: z.array(Blame),
});
export type TripupDetail = z.infer<typeof TripupDetail>;

/** The members of a roll-up that can be fixed: every member that is not manual-only. */
export function fixableMembers(tripup: Pick<TripupDetail, "members" | "manualOnlyMembers">): string[] {
  return tripup.members.filter((member) => !tripup.manualOnlyMembers.includes(member));
}

/** How unused_skill roll-ups group their members, the same words in the core, the app, the CLI, and MCP. */
export const UNUSED_SKILL_GROUPS = {
  agentLoadable: "Agents can load these, but didn't",
  manualOnly:
    "Manual-only: you have to invoke these yourself (`disable-model-invocation: true`), so agents never load them. If you didn't use them either, consider removing them.",
} as const;

/**
 * An unused_skill roll-up's members in their two groups (agent-loadable first, then manual-only),
 * leaving out an empty group; empty for other trip-ups. `fixable`: each member can be fixed on its own.
 */
export function unusedSkillGroups(
  tripup: Pick<TripupDetail, "detector" | "fixPerMember" | "members" | "manualOnlyMembers">,
): Array<{ label: string; heading: string; members: string[]; fixable: boolean }> {
  if (tripup.detector !== "unused_skill" || (!tripup.fixPerMember && tripup.manualOnlyMembers.length === 0)) return [];
  return [
    { label: UNUSED_SKILL_GROUPS.agentLoadable, members: fixableMembers(tripup), fixable: true },
    { label: UNUSED_SKILL_GROUPS.manualOnly, members: tripup.manualOnlyMembers, fixable: false },
  ]
    .filter((group) => group.members.length > 0)
    .map((group) => ({ ...group, heading: unusedSkillGroupHeading(group.label, group.members.length) }));
}

/** A group's label with its count after the first phrase: "Manual-only (20): you have to …", "Agents can load these, but didn't (8)". */
export function unusedSkillGroupHeading(label: string, count: number): string {
  const colon = label.indexOf(":");
  return colon < 0 ? `${label} (${count})` : `${label.slice(0, colon)} (${count})${label.slice(colon)}`;
}

/** Skills and docs: how often each document (and each section of it) is read, by agent. */
export const SectionUsage = z.object({
  idx: z.number().int(),
  level: z.number().int(),
  title: z.string(),
  startLine: z.number().int(),
  endLine: z.number().int(),
  reads: z.number().int(),
});
export type SectionUsage = z.infer<typeof SectionUsage>;

export const DocumentUsage = z.object({
  document: TripupDocument.extend({ scope: Scope, kind: z.enum(["instructions", "skill_file"]) }),
  /** Touches, by sessions in any project: reads, edits, searches, commands naming the file, and skill loads of a SKILL.md. */
  touches: z.number().int(),
  /** Reads of the file itself that read it (not of a missing file, nor failed): the reads Files counts. */
  reads: z.number().int(),
  /** Sessions with any touch. */
  sessions: z.number().int(),
  firstTouched: z.string().nullable(),
  lastTouched: z.string().nullable(),
  /** Touch counts by agent; the share per agent is the agent skew column. */
  byAgent: z.partialRecord(Agent, z.number().int()),
  /** Ranged and whole reads by section of the current version (Markdown only). */
  sections: z.array(SectionUsage),
  /**
   * How the direct reads (`reads`) map onto `sections`: mapped + changedSince + rangeUnknown = reads.
   * A read is mapped when it read the version on disk now, or an unknown version (before Tripup first
   * observed the file) while no change has been observed since; `assumed` counts the latter.
   */
  readMapping: z.object({
    mapped: z.number().int(),
    /** Of `mapped`: reads of an unknown version, assumed current because the file has not changed since Tripup first saw it. */
    assumed: z.number().int(),
    /** Reads of another version, or of an unknown version of a file that has changed since: not placed on sections. */
    changedSince: z.number().int(),
    /** Reads of the current version whose line range is unknown (for example piped through other commands). */
    rangeUnknown: z.number().int(),
  }),
});
export type DocumentUsage = z.infer<typeof DocumentUsage>;

/** How a catalog document is shown: `~/…` for global documents, relative to the project root for project documents. */
export function documentLabel(document: { scope: Scope; relPath: string }): string {
  return document.scope.kind === "global" ? `~/${document.relPath}` : document.relPath;
}

/** Files: one repository file agents read or edited (file_touches), with the corrections that blamed it. */
export const FileUsage = z.object({
  /** Relative to the project root. */
  relPath: z.string(),
  kind: FileKind,
  /** Touches (one per tool call) by the project's sessions: reads + edits. */
  touches: z.number().int(),
  /** Reads that read the file (not of a missing file, nor failed): the reads Skills and docs counts. */
  reads: z.number().int(),
  edits: z.number().int(),
  /** Sessions that read or edited it. */
  sessions: z.number().int(),
  firstTouched: z.string(),
  lastTouched: z.string(),
  byAgent: z.partialRecord(Agent, z.number().int()),
  /** Corrections whose classifier named this file as what misled the agent. */
  blamed: z.number().int(),
  /** The misled_by_file trip-up for this file, when there is one. */
  tripupKey: z.string().nullable(),
});
export type FileUsage = z.infer<typeof FileUsage>;

/** Files: the most blamed, then most touched files that match, and how many match in all. */
export const FileList = z.object({
  files: z.array(FileUsage),
  /** Every matching file, listed or not. */
  total: z.number().int(),
});
export type FileList = z.infer<typeof FileList>;
