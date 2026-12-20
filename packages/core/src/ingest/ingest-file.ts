import type { Agent, FilterCounts, TranscriptRole } from "@tripup/contracts";
import { transaction } from "../db/open.ts";
import type { AdapterEnv, LineAdapter, RecordOutput, TranscriptState } from "./adapter.ts";
import { ANTIGRAVITY_PARSER_VERSION, readAntigravity } from "./antigravity.ts";
import { completeLines } from "./lines.ts";
import { evidenceText } from "./results.ts";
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

/**
 * Does the file need reading? (docs/ARCHITECTURE.md, Ingest identity rules) `size` and `mtime_ms` are
 * recorded only when a read reached the end of the file, so a read that was interrupted or failed
 * leaves them stale and the file is read again.
 */
export function needsIngest(file: DiscoveredFile, row: SourceFileRow | undefined, parserVersion: number): boolean {
  if (!row) return true;
  if (row.parser_version !== parserVersion || row.inode !== file.inode) return true;
  if (row.size !== file.size || row.mtime_ms !== file.mtimeMs) return true;
  return row.gone_at !== null || row.error !== null;
}

function mustRestart(file: DiscoveredFile, row: SourceFileRow, parserVersion: number): boolean {
  return row.parser_version !== parserVersion || row.inode !== file.inode || file.size < row.consumed_offset;
}

/**
 * Accumulates adapter output for one source file and writes it to the database.
 *
 * Appending (new lines of a file read before, or a first read): batches are written as they fill,
 * each in one transaction that also records the consumed offset, so a crash never loses or
 * duplicates lines. Replacing (a re-read from the start of a file that has events, and every .zst
 * read): the output is held until the end of the file and swapped in with one transaction, so a
 * failed re-read leaves the previous events in place.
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
  private readonly replace: boolean;

  constructor(
    store: IngestStore,
    row: SourceFileRow,
    agent: Agent,
    parserVersion: number,
    file: DiscoveredFile,
    state: TranscriptState,
    replace: boolean,
  ) {
    this.store = store;
    this.row = row;
    this.agent = agent;
    this.parserVersion = parserVersion;
    this.file = file;
    this.state = state;
    this.replace = replace;
    this.sessionId = replace ? null : row.session_id;
    this.parseErrors = replace ? 0 : row.parse_errors;
    this.filterCounts = replace ? {} : (JSON.parse(row.filter_counts) as FilterCounts);
  }

  add(offset: number, out: RecordOutput, bytes: number) {
    if (out.filtered) this.filterCounts[out.filtered] = (this.filterCounts[out.filtered] ?? 0) + 1;
    if (out.events.length > 0 || out.results.length > 0) {
      for (const result of out.results) result.text = evidenceText(result.text);
      this.batch.push({ offset, out });
    }
    this.batchBytes += bytes;
  }

  skip(bytes: number) {
    this.batchBytes += bytes;
  }

  parseError() {
    this.parseErrors++;
    this.result.parseErrors++;
  }

  /** An appending writer flushes when its batch is full; a replacing writer holds everything. */
  get full() {
    return !this.replace && (this.batch.length >= BATCH_LINES || this.batchBytes >= BATCH_BYTES);
  }

  /** Writes the batch. `complete`: the read reached the end of the file, so its stat is recorded. */
  flush(consumedOffset: number, complete: boolean) {
    const now = new Date().toISOString();
    transaction(this.store.db, () => {
      const touched = new Set<number>();
      if (this.replace) {
        if (this.row.session_id !== null) touched.add(this.row.session_id);
        this.store.resetSourceFile(this.row.id);
      }
      this.syncSession();
      if (this.sessionId !== null && !this.ignored) {
        for (const { offset, out } of this.batch) {
          const { inserted, invalid } = this.store.insertEvents(this.row.id, this.sessionId, offset, out.events, this.agent, touched);
          this.result.eventsInserted += inserted;
          this.parseErrors += invalid;
          this.result.parseErrors += invalid;
          for (const result of out.results) this.store.applyResult(result, touched);
        }
      }
      for (const id of touched) this.store.sessionChanged(id);
      this.store.saveProgress(
        this.row.id,
        {
          size: complete ? this.file.size : this.row.size,
          mtimeMs: complete ? this.file.mtimeMs : this.row.mtime_ms,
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
  const row = store.sourceFile(file.path, file.agent, file.role);
  let start: number;
  let state: S;
  if (zstd || mustRestart(file, row, adapter.parserVersion) || row.state === null) {
    start = 0;
    state = adapter.initialState(file.path);
  } else if (file.size === row.consumed_offset) {
    // Only the mtime moved.
    store.touchSourceFile(row.id, file.size, file.mtimeMs);
    return { bytesRead: 0, eventsInserted: 0, parseErrors: 0 };
  } else {
    start = row.consumed_offset;
    state = JSON.parse(row.state) as S;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    // A read from the start replaces what the file had; .zst files cannot resume, so always replace.
    const replace = zstd || (start === 0 && row.consumed_offset > 0) || attempt > 0;
    const writer = new FileWriter(store, row, adapter.agent, adapter.parserVersion, file, state, replace);
    let consumed = start;
    let restart = false;
    for await (const line of completeLines(file.path, start, zstd)) {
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
      if (writer.full) writer.flush(consumed, false);
    }
    if (!restart) {
      writer.flush(consumed, true);
      return writer.result;
    }
    // The adapter keeps its state (it learned the file's mode) and reads again from the start.
    start = 0;
  }
  throw new Error("adapter asked to re-read the file twice");
}

/** Reads an Antigravity conversation database (whole file, through a copy) and replaces its events. */
export function ingestAntigravity(store: IngestStore, file: DiscoveredFile, env: AdapterEnv): FileIngestResult {
  const conversation = readAntigravity(file.path, env, new Date(file.mtimeMs).toISOString());
  const row = store.sourceFile(file.path, file.agent, file.role);
  const writer = new FileWriter(store, row, "antigravity", ANTIGRAVITY_PARSER_VERSION, file, conversation.state, true);
  for (const step of conversation.steps) writer.add(step.idx, { events: step.events, results: [] }, 0);
  writer.flush(file.size, true);
  return { bytesRead: file.size, eventsInserted: writer.result.eventsInserted, parseErrors: writer.result.parseErrors };
}
