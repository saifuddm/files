import { z } from "zod";

/**
 * What the tool result says about a read (docs/ARCHITECTURE.md, Read evidence). `null` until the
 * result has been ingested; `error` is an error result with no recognized cause.
 */
export const ReadEvidence = z.enum(["ok", "past_end", "empty", "missing", "error"]);
export type ReadEvidence = z.infer<typeof ReadEvidence>;

const line = z.number().int().positive();

const common = {
  /** ISO 8601 timestamp of the record. */
  ts: z.string(),
  /** The agent's tool name (`Read`, `Bash`, `exec_command`, `view_file`, …); null for non-tool events. */
  tool: z.string().nullable(),
  /** The agent's call ID (`toolu_…`, `call_…`); results join to events by it. */
  callId: z.string().nullable(),
};

export const ReadEvent = z.object({
  kind: z.literal("read"),
  ...common,
  path: z.string(),
  startLine: line.nullable(),
  /** null = to the end of the file. */
  endLine: line.nullable(),
  /** `tail -n N`: the last N lines. */
  fromEnd: line.nullable(),
  whole: z.boolean(),
  /** false for a range-less touch from a command that was not fully parsed. */
  exact: z.boolean(),
  /** The command named more than one file, so its output and range are shared. */
  rangeShared: z.boolean(),
  /** The command sent its stdout elsewhere (`> f`, `>&2`): the agent did not see what was read. */
  redirected: z.boolean(),
  via: z.string(),
});

export const SearchEvent = z.object({
  kind: z.literal("search"),
  ...common,
  path: z.string(),
  pattern: z.string().nullable(),
  via: z.string(),
});

export const SkillLoadEvent = z.object({
  kind: z.literal("skill_load"),
  ...common,
  name: z.string(),
  via: z.enum(["Skill", "slash_command", "codex_skill"]),
});

export const ExecEvent = z.object({
  kind: z.literal("exec"),
  ...common,
  command: z.string(),
  cwd: z.string().nullable(),
  /** Every segment was understood by the shell parser. */
  parsed: z.boolean(),
});

export const EditEvent = z.object({
  kind: z.literal("edit"),
  ...common,
  path: z.string(),
  via: z.string(),
});

export const ToolErrorEvent = z.object({
  kind: z.literal("tool_error"),
  ...common,
  message: z.string(),
});

export const UserMessageEvent = z.object({
  kind: z.literal("user_message"),
  ...common,
  text: z.string(),
});

export const AssistantEndEvent = z.object({ kind: z.literal("assistant_end"), ...common });
export const CompactionEvent = z.object({ kind: z.literal("compaction"), ...common });

/** What an adapter produces. Stored rows add identity and result columns (StoredEvent). */
export const NormalizedEvent = z.discriminatedUnion("kind", [
  ReadEvent,
  SearchEvent,
  SkillLoadEvent,
  ExecEvent,
  EditEvent,
  ToolErrorEvent,
  UserMessageEvent,
  AssistantEndEvent,
  CompactionEvent,
]);
export type NormalizedEvent = z.infer<typeof NormalizedEvent>;

export const EventKind = z.enum([
  "read",
  "search",
  "skill_load",
  "exec",
  "edit",
  "tool_error",
  "user_message",
  "assistant_end",
  "compaction",
]);
export type EventKind = z.infer<typeof EventKind>;

/** Columns filled when the tool result for the event's call ID is ingested. */
export const EventResult = z.object({
  resultLines: z.number().int().nonnegative().nullable(),
  evidence: ReadEvidence.nullable(),
  resultError: z.boolean().nullable(),
  exitCode: z.number().int().nullable(),
  /** The line of the result that is evidence (or its head), kept for error and non-ok results only. */
  resultExcerpt: z.string().nullable(),
});
export type EventResult = z.infer<typeof EventResult>;

export const StoredEvent = z.intersection(
  NormalizedEvent,
  EventResult.extend({
    id: z.number().int(),
    sessionId: z.number().int(),
    sourceFileId: z.number().int(),
    lineOffset: z.number().int(),
    seq: z.number().int(),
  }),
);
export type StoredEvent = z.infer<typeof StoredEvent>;
