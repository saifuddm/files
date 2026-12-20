import type { Agent, FilterCounts, TranscriptRole } from "@tripup/contracts";
import { transaction } from "../db/open.ts";
import type { AdapterEnv, LineAdapter, RecordOutput, TranscriptState } from "./adapter.ts";
import { ANTIGRAVITY_PARSER_VERSION, readAntigravity } from "./antigravity.ts";
import { completeLines } from "./lines.ts";
import type { IngestStore, SourceFileRow } from "./store.ts";

/** A source file found on disk by discovery. */
export interface DiscoveredFile {
  path: string;
  agent: Agent;
  role: TranscriptRole;
  size: number;
  mtimeMs: number;
  inode: number;
}

export interface FileIngestResult {
  bytesRead: number;
  eventsInserted: number;
  parseErrors: number;
}

/** Lines per transaction; also bounded by bytes so 7 MB lines do not pile up. */
const BATCH_LINES = 2000;
const BATCH_BYTES = 16 << 20;
const PREFIX_BYTES = 400;

/** Does the file need reading? (docs/ARCHITECTURE.md, Ingest identity rules) */
export function needsIngest(file: DiscoveredFile, row: SourceFileRow | undefined, parserVersion: number): boolean {
  if (!row) return true;
  if (row.parser_version !== parserVersion || row.inode !== file.inode) return true;
  if (row.size !== file.size || row.mtime_ms !== file.mtimeMs) return true;
  return row.gone_at !== null;
}

function mustRestart(file: DiscoveredFile, row: SourceFileRow, parserVersion: number, wholeFileFormat: boolean): boolean {
  if (row.parser_version !== parserVersion || row.inode !== file.inode || file.size < row.consumed_offset) return true;
  return wholeFileFormat && (row.size !== file.size || row.mtime_ms !== file.mtimeMs);
}

/**
 * Accumulates adapter output for one source file and writes it in batches. Each batch is one
 * transaction that also records the consumed offset, so a crash never loses or duplicates lines.
 */
class FileWriter {
  private sessionId: number | null;
  private ignored = false;
  private synced = "";
  private batch: Array<{ offset: number; out: RecordOutput }> = [];
  private batchBytes = 0;
  readonly result: FileIngestResult = { bytesRead: 0, eventsInserted: 0, parseErrors: 0 };
  private parseErrors: number;
  private readonly filterCounts: FilterCounts;
  private readonly store: IngestStore;
  private readonly row: SourceFileRow;
  private readonly agent: Agent;
  private readonly parserVersion: number;
  private readonly file: DiscoveredFile;
  private readonly state: TranscriptState;

  constructor(store: IngestStore, row: SourceFileRow, agent: Agent, parserVersion: number, file: DiscoveredFile, state: TranscriptState) {
    this.store = store;
    this.row = row;
    this.agent = agent;
    this.parserVersion = parserVersion;
    this.file = file;
    this.state = state;
    this.sessionId = row.session_id;
    this.parseErrors = row.parse_errors;
    this.filterCounts = JSON.parse(row.filter_counts) as FilterCounts;
  }

  add(offset: number, out: RecordOutput, bytes: number) {
    if (out.filtered) this.filterCounts[out.filtered] = (this.filterCounts[out.filtered] ?? 0) + 1;
    if (out.events.length > 0 || out.results.length > 0) this.batch.push({ offset, out });
    this.batchBytes += bytes;
  }

  skip(bytes: number) {
    this.batchBytes += bytes;
  }

  parseError() {
    this.parseErrors++;
    this.result.parseErrors++;
  }

  get full() {
    return this.batch.length >= BATCH_LINES || this.batchBytes >= BATCH_BYTES;
  }

  flush(consumedOffset: number) {
    const now = new Date().toISOString();
    transaction(this.store.db, () => {
      this.syncSession();
      let minTs: string | null = null;
      let maxTs: string | null = null;
      if (this.sessionId !== null && !this.ignored) {
        for (const { offset, out } of this.batch) {
          const { inserted, invalid } = this.store.insertEvents(this.row.id, this.sessionId, offset, out.events, this.agent);
          this.result.eventsInserted += inserted;
          this.parseErrors += invalid;
          this.result.parseErrors += invalid;
          for (const event of out.events) {
            if (minTs === null || event.ts < minTs) minTs = event.ts;
            if (maxTs === null || event.ts > maxTs) maxTs = event.ts;
          }
          for (const result of out.results) this.store.applyResult(result);
        }
        if (minTs !== null && maxTs !== null) this.store.touchSession(this.sessionId, minTs, maxTs);
      }
      this.store.saveProgress(
        this.row.id,
        {
          size: this.file.size,
          mtimeMs: this.file.mtimeMs,
          inode: this.file.inode,
          consumedOffset,
          parserVersion: this.parserVersion,
          state: this.state,
          parseErrors: this.parseErrors,
          filterCounts: this.filterCounts,
          sessionId: this.sessionId,
          role: this.state.role,
        },
        now,
      );
    });
    this.result.bytesRead += this.batchBytes;
    this.batch = [];
    this.batchBytes = 0;
  }

  /** Creates or updates the session when the transcript's identity, role, cwd, or remote changed. */
  private syncSession() {
    const key = JSON.stringify([this.state.externalId, this.state.role, this.state.cwd, this.state.gitRemote]);
    if (key === this.synced || this.state.externalId === null) return;
    const session = this.store.ensureSession(this.agent, this.state);
    this.sessionId = session.id;
    this.ignored = session.ignored;
    this.synced = key;
  }
}

/** Reads the new complete lines of a JSONL (or .jsonl.zst) transcript. */
export async function ingestJsonl<S extends TranscriptState>(
  store: IngestStore,
  adapter: LineAdapter<S>,
  file: DiscoveredFile,
  env: AdapterEnv,
): Promise<FileIngestResult> {
  const zstd = file.path.endsWith(".zst");
  let row = store.sourceFile(file.path, file.agent, file.role);
  let state: S;
  if (mustRestart(file, row, adapter.parserVersion, zstd) || row.state === null) {
    transaction(store.db, () => store.resetSourceFile(row.id));
    row = { ...row, consumed_offset: 0, parse_errors: 0, filter_counts: "{}", session_id: null };
    state = adapter.initialState(file.path);
  } else if (zstd || file.size === row.consumed_offset) {
    // Unchanged (a changed .zst always restarts above), or only the mtime moved.
    store.touchSourceFile(row.id, file.size, file.mtimeMs);
    return { bytesRead: 0, eventsInserted: 0, parseErrors: 0 };
  } else {
    state = JSON.parse(row.state) as S;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const writer = new FileWriter(store, row, adapter.agent, adapter.parserVersion, file, state);
    let consumed = row.consumed_offset;
    let restart = false;
    for await (const line of completeLines(file.path, row.consumed_offset, zstd)) {
      consumed = line.offset + line.bytes.length + 1;
      if (line.bytes.length > 0) {
        const prefix = line.bytes.toString("latin1", 0, Math.min(line.bytes.length, PREFIX_BYTES));
        if (adapter.skip(prefix)) {
          writer.skip(line.bytes.length + 1);
        } else {
          let out: RecordOutput;
          try {
            out = adapter.parse(JSON.parse(line.bytes.toString("utf8")), state, env);
          } catch {
            writer.parseError();
            continue;
          }
          if (out.restart) {
            restart = true;
            break;
          }
          writer.add(line.offset, out, line.bytes.length + 1);
        }
      }
      if (writer.full) writer.flush(consumed);
    }
    if (!restart) {
      writer.flush(consumed);
      return writer.result;
    }
    transaction(store.db, () => store.resetSourceFile(row.id));
    row = { ...row, consumed_offset: 0, parse_errors: 0, filter_counts: "{}", session_id: null };
  }
  throw new Error("adapter asked to re-read the file twice");
}

/** Reads an Antigravity conversation database (whole file, through a copy). */
export function ingestAntigravity(store: IngestStore, file: DiscoveredFile, env: AdapterEnv): FileIngestResult {
  const conversation = readAntigravity(file.path, env, new Date(file.mtimeMs).toISOString());
  let row = store.sourceFile(file.path, file.agent, file.role);
  transaction(store.db, () => store.resetSourceFile(row.id));
  row = { ...row, consumed_offset: 0, parse_errors: 0, filter_counts: "{}", session_id: null };
  const writer = new FileWriter(store, row, "antigravity", ANTIGRAVITY_PARSER_VERSION, file, conversation.state);
  for (const step of conversation.steps) writer.add(step.idx, { events: step.events, results: [] }, 0);
  writer.flush(file.size);
  return { bytesRead: file.size, eventsInserted: writer.result.eventsInserted, parseErrors: writer.result.parseErrors };
}
