import { z } from "zod";

export const Agent = z.enum(["claude", "codex", "antigravity"]);
export type Agent = z.infer<typeof Agent>;

/** A session groups transcripts; each transcript (source file) is the session's main one or a subagent's. */
export const TranscriptRole = z.enum(["main", "subagent"]);
export type TranscriptRole = z.infer<typeof TranscriptRole>;

/** Why a user-role record with text was not stored as a `user_message`. */
export const UserMessageFilterReason = z.enum([
  "meta",
  "compaction_summary",
  "slash_command",
  "local_command",
  "system",
  "t3_injected",
  "subagent_prompt",
]);
export type UserMessageFilterReason = z.infer<typeof UserMessageFilterReason>;

export const FilterCounts = z.partialRecord(UserMessageFilterReason, z.number().int().nonnegative());
export type FilterCounts = z.infer<typeof FilterCounts>;

export const SourceFile = z.object({
  id: z.number().int(),
  path: z.string(),
  agent: Agent,
  role: TranscriptRole,
  sessionId: z.number().int().nullable(),
  size: z.number().int(),
  mtimeMs: z.number(),
  consumedOffset: z.number().int(),
  parserVersion: z.number().int(),
  parseErrors: z.number().int(),
  filterCounts: FilterCounts,
  error: z.string().nullable(),
  goneAt: z.string().nullable(),
  ingestedAt: z.string().nullable(),
});
export type SourceFile = z.infer<typeof SourceFile>;
