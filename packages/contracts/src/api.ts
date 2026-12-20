import { z } from "zod";
import { Agent } from "./sources.ts";

/** Bump when a CLI or API payload changes incompatibly. */
export const ENVELOPE_SCHEMA_VERSION = 1;

export const ErrorCode = z.enum([
  "bad_request",
  "not_found",
  "conflict",
  "core_unavailable",
  "provider_failed",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

/** Every CLI `--json` output and API response is one of these. */
export const envelope = <T extends z.ZodType>(data: T) =>
  z.discriminatedUnion("ok", [
    z.object({ schemaVersion: z.literal(ENVELOPE_SCHEMA_VERSION), ok: z.literal(true), data }),
    z.object({
      schemaVersion: z.literal(ENVELOPE_SCHEMA_VERSION),
      ok: z.literal(false),
      error: z.object({ code: ErrorCode, message: z.string() }),
    }),
  ]);

/** Result of one ingest sweep (`tripup scan`, the status endpoint, the ingest worker). */
export const SweepStats = z.object({
  startedAt: z.string(),
  elapsedMs: z.number(),
  filesSeen: z.number().int(),
  filesIngested: z.number().int(),
  filesFailed: z.number().int(),
  filesGone: z.number().int(),
  bytesRead: z.number().int(),
  eventsInserted: z.number().int(),
  parseErrors: z.number().int(),
  sessionsResolved: z.number().int(),
  documentsChanged: z.number().int(),
  errors: z.array(z.object({ path: z.string(), agent: Agent.nullable(), message: z.string() })),
});
export type SweepStats = z.infer<typeof SweepStats>;
