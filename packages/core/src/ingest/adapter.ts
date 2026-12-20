import type { Agent, NormalizedEvent, TranscriptRole, UserMessageFilterReason } from "@tripup/contracts";

/** An event as an adapter emits it; the store adds identity, session, and result columns. */
export type EventDraft = NormalizedEvent & {
  /** The agent's own ID for this record (uuid, call_id, item id); duplicates across files are dropped. */
  dedupeKey: string | null;
  /** Replayed history (forked transcripts); a non-replayed copy of the same record wins. */
  replay?: boolean;
};

export interface ToolResultDraft {
  callId: string;
  isError: boolean;
  /** Result text, truncated by the adapter if huge. */
  text: string;
  exitCode: number | null;
  /** Claude Read's structured result. */
  readMeta: { startLine: number; numLines: number; totalLines: number } | null;
  /** Lines of the tool's own output (stdout, or Read's numbered lines); null when unknown. */
  outputLines: number | null;
}

export interface RecordOutput {
  events: EventDraft[];
  results: ToolResultDraft[];
  filtered?: UserMessageFilterReason;
  /** The adapter learned something that invalidates this file's earlier output: re-read it from the start, keeping the adapter state. */
  restart?: boolean;
}

/** Per-file adapter state, persisted in `source_files.state` between appends. */
export interface TranscriptState {
  externalId: string | null;
  role: TranscriptRole;
  /** First cwd of the transcript. */
  cwd: string | null;
  gitRemote: string | null;
}

export interface AdapterEnv {
  home: string;
  /** realpath when the path exists, else the path unchanged. Cached. */
  realpath(path: string): string;
  /** Tool name of an earlier call: this worker's cache, then the stored events. null when unknown. */
  toolOf(callId: string): string | null;
  /** Records a call's tool name for `toolOf`. */
  rememberTool(callId: string, tool: string): void;
}

export interface LineAdapter<S extends TranscriptState> {
  agent: Agent;
  /** Bump when output changes; files ingested by an older version are re-read from the start. */
  parserVersion: number;
  initialState(path: string): S;
  /** Cheap check on the first bytes of a line (latin1-decoded): true = never parse this line. */
  skip(prefix: string): boolean;
  parse(record: unknown, state: S, env: AdapterEnv): RecordOutput;
}

export const EMPTY_OUTPUT: RecordOutput = Object.freeze({ events: [], results: [] }) as RecordOutput;

/** Largest result text kept for evidence matching. */
export const MAX_RESULT_TEXT = 64 * 1024;
