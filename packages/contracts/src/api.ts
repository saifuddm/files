import { z } from "zod";
import { DocumentUsage, FileList, Tripup, TripupDetail } from "./findings.ts";
import { FileKind } from "./catalog.ts";
import { FixProposal, PromptPreview } from "./fixes.ts";
import { Followup, FollowupDetail } from "./followups.ts";
import { ModelInfo, ProviderId, ProviderRole, ProviderStatus } from "./providers.ts";
import { ScopeSummary } from "./scopes.ts";
import { Settings, SettingsPatch } from "./settings.ts";
import { Agent } from "./sources.ts";

/** Bump when a CLI or API payload changes incompatibly. */
export const ENVELOPE_SCHEMA_VERSION = 1;

export const ErrorCode = z.enum([
  "bad_request",
  "unauthorized",
  /** The request came through a Host or Origin that is not the core's own (DNS rebinding, another web page). */
  "forbidden",
  "not_found",
  "conflict",
  /** The prompt for this role and scope must be shown and acknowledged before the first send. */
  "ack_required",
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
  /** Events stored after the sweep (status's `counts.events`): inserts minus duplicates and replaced lines. */
  eventsStored: z.number().int(),
  parseErrors: z.number().int(),
  sessionsResolved: z.number().int(),
  documentsChanged: z.number().int(),
  /** Sessions whose findings were (re)computed by the deterministic detectors. */
  sessionsDetected: z.number().int(),
  /** Sessions sent to the `detect` provider for repeated_correction, and how many of those failed. */
  sessionsClassified: z.number().int(),
  classificationsFailed: z.number().int(),
  errors: z.array(z.object({ path: z.string(), agent: Agent.nullable(), message: z.string() })),
});
export type SweepStats = z.infer<typeof SweepStats>;

/** `<dataDir>/core.json`: how clients reach the running core (mode 0600). */
export const CoreInfo = z.object({
  pid: z.number().int(),
  port: z.number().int(),
  token: z.string(),
  startedAt: z.string(),
  version: z.string(),
  dataDir: z.string(),
});
export type CoreInfo = z.infer<typeof CoreInfo>;

export const CoreStatus = z.object({
  version: z.string(),
  pid: z.number().int(),
  startedAt: z.string(),
  dataDir: z.string(),
  sweep: z.object({
    running: z.boolean(),
    progress: z.object({ done: z.number().int(), total: z.number().int() }).nullable(),
    last: SweepStats.nullable(),
    lastError: z.string().nullable(),
  }),
  counts: z.object({
    sessions: z.number().int(),
    sessionsPending: z.number().int(),
    events: z.number().int(),
    documents: z.number().int(),
    findings: z.number().int(),
    tripups: z.number().int(),
  }),
});
export type CoreStatus = z.infer<typeof CoreStatus>;

/** Server-sent events on `/v1/events`: something changed, refetch what shows it. */
export const CoreEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sweep_started") }),
  z.object({ type: z.literal("sweep_progress"), done: z.number().int(), total: z.number().int() }),
  z.object({ type: z.literal("sweep_done"), stats: SweepStats }),
  z.object({ type: z.literal("sweep_failed"), message: z.string() }),
  z.object({ type: z.literal("fix_updated"), proposalId: z.number().int(), tripupKey: z.string(), status: FixProposal.shape.status }),
  z.object({ type: z.literal("settings_updated") }),
]);
export type CoreEvent = z.infer<typeof CoreEvent>;

/**
 * Acknowledges the prompt last shown for this role and scope (GET fix-prompt or detect-prompt). The
 * core refuses when its provider or prompt shape changed since; `provider` and `shape` from the
 * preview make the binding explicit.
 */
export const AckRequest = z.object({ role: ProviderRole, scope: z.string(), provider: ProviderId.nullable().optional(), shape: z.string().optional() });
/** The user saw the prompt for this role and scope and agreed to send it to this provider. */
export const Ack = z.object({ role: ProviderRole, scope: z.string(), provider: ProviderId, acknowledgedAt: z.string() });
export type Ack = z.infer<typeof Ack>;
/**
 * Whether repeated-correction detection is waiting for the user: with a provider that sends prompts
 * off this Mac, a project's sessions are classified only after its detect prompt is acknowledged.
 */
export const DetectStatus = z.object({
  provider: ProviderId.nullable(),
  /** The detect model runs on this Mac: no acknowledgement is needed. */
  local: z.boolean(),
  /** Project scope keys whose detect prompt has not been acknowledged for this provider (empty when local or off). */
  waiting: z.array(z.string()),
});
export type DetectStatus = z.infer<typeof DetectStatus>;
export const GenerateFixRequest = z.object({
  /** A failed (or failing) proposal this one escalates from: the next rung of the ladder. */
  escalateFrom: z.number().int().nullable().optional(),
  /** For a trip-up with `fixPerMember` (an unused_skill roll-up): the member to fix. */
  member: z.string().nullable().optional(),
});

/**
 * The HTTP API, the single list phases 3 (CLI, MCP) and 4 (UI) build against. Paths take
 * `:params`; `query` and `body` list what a request may carry. Every response is the envelope of
 * `response`.
 */
export const API = {
  status: { method: "GET", path: "/v1/status", response: CoreStatus },
  scan: { method: "POST", path: "/v1/scan", response: SweepStats },
  scopes: { method: "GET", path: "/v1/scopes", response: z.array(ScopeSummary) },
  tripups: { method: "GET", path: "/v1/tripups", query: z.object({ scope: z.string().optional() }), response: z.array(Tripup) },
  tripup: { method: "GET", path: "/v1/tripups/:key", response: TripupDetail },
  usage: { method: "GET", path: "/v1/usage", query: z.object({ scope: z.string().optional() }), response: z.array(DocumentUsage) },
  /** `q`: only files whose path contains it, ignoring case. */
  files: { method: "GET", path: "/v1/files", query: z.object({ scope: z.string(), kind: FileKind.optional(), q: z.string().optional() }), response: FileList },
  fixPrompt: {
    method: "GET",
    path: "/v1/tripups/:key/fix-prompt",
    query: z.object({ escalateFrom: z.string().optional(), member: z.string().optional() }),
    response: PromptPreview,
  },
  detectPrompt: { method: "GET", path: "/v1/detect-prompt", query: z.object({ scope: z.string() }), response: PromptPreview },
  detectStatus: { method: "GET", path: "/v1/detect-status", response: DetectStatus },
  acknowledge: { method: "POST", path: "/v1/acks", body: AckRequest, response: Ack },
  generateFix: { method: "POST", path: "/v1/tripups/:key/fixes", body: GenerateFixRequest, response: FixProposal },
  fixes: { method: "GET", path: "/v1/fixes", query: z.object({ tripup: z.string().optional() }), response: z.array(FixProposal) },
  fix: { method: "GET", path: "/v1/fixes/:id", response: FixProposal },
  applyFix: { method: "POST", path: "/v1/fixes/:id/apply", response: FixProposal },
  revertFix: { method: "POST", path: "/v1/fixes/:id/revert", response: FixProposal },
  followups: { method: "GET", path: "/v1/followups", query: z.object({ scope: z.string().optional() }), response: z.array(Followup) },
  followup: { method: "GET", path: "/v1/followups/:id", response: FollowupDetail },
  providers: { method: "GET", path: "/v1/providers", response: z.array(ProviderStatus) },
  models: { method: "GET", path: "/v1/providers/:id/models", response: z.array(ModelInfo) },
  settings: { method: "GET", path: "/v1/settings", response: Settings },
  updateSettings: { method: "PUT", path: "/v1/settings", body: SettingsPatch, response: Settings },
} as const;
export type ApiName = keyof typeof API;

/**
 * The SSE stream (not an envelope): `data:` lines of CoreEvent JSON. Authenticated like every other
 * endpoint, by the `Authorization` header only (no `?token=`), so a browser reads it with fetch
 * streaming (`createApiClient().events`), not `EventSource`.
 */
export const EVENTS_PATH = "/v1/events";
