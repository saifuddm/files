import { NormalizedEvent, type Agent, type EventKind, type FilterCounts, type TranscriptRole } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import type { EventDraft, ToolResultDraft, TranscriptState } from "./adapter.ts";
import { resultFor } from "./results.ts";

/** Ingest's SQL. Callers wrap calls in a transaction (db/open.ts `transaction`). */

export interface SourceFileRow {
  id: number;
  path: string;
  agent: Agent;
  role: TranscriptRole;
  session_id: number | null;
  size: number;
  mtime_ms: number;
  inode: number;
  consumed_offset: number;
  parser_version: number;
  state: string | null;
  parse_errors: number;
  filter_counts: string;
  error: string | null;
  gone_at: string | null;
}

export interface FileProgress {
  size: number;
  mtimeMs: number;
  inode: number;
  consumedOffset: number;
  parserVersion: number;
  state: unknown;
  parseErrors: number;
  filterCounts: FilterCounts;
  sessionId: number | null;
  role: TranscriptRole;
}

export class IngestStore {
  readonly db: Db;
  private readonly ignoredCwdPrefix: string;
  private readonly statements;

  constructor(db: Db, providerRunDir: string) {
    this.db = db;
    this.ignoredCwdPrefix = providerRunDir.endsWith("/") ? providerRunDir : `${providerRunDir}/`;
    this.statements = {
      allFiles: db.prepare("SELECT * FROM source_files"),
      fileByPath: db.prepare("SELECT * FROM source_files WHERE path = ?"),
      insertFile: db.prepare("INSERT INTO source_files (path, agent, role) VALUES (?, ?, ?) RETURNING *"),
      deleteFileEvents: db.prepare("DELETE FROM events WHERE source_file_id = ?"),
      resetFile: db.prepare(
        "UPDATE source_files SET consumed_offset = 0, state = NULL, parse_errors = 0, filter_counts = '{}', error = NULL, session_id = NULL WHERE id = ?",
      ),
      saveProgress: db.prepare(
        `UPDATE source_files SET size = ?, mtime_ms = ?, inode = ?, consumed_offset = ?, parser_version = ?, state = ?,
           parse_errors = ?, filter_counts = ?, session_id = ?, role = ?, error = NULL, gone_at = NULL, ingested_at = ? WHERE id = ?`,
      ),
      touchFile: db.prepare("UPDATE source_files SET size = ?, mtime_ms = ?, gone_at = NULL WHERE id = ?"),
      markGone: db.prepare("UPDATE source_files SET gone_at = ? WHERE id = ? AND gone_at IS NULL"),
      // Only the error: the stat fields stay at the last complete read, so the file is retried next sweep.
      markError: db.prepare("UPDATE source_files SET error = ? WHERE id = ?"),
      sessionByKey: db.prepare("SELECT id, cwd, cwd_from_main, git_remote, project_status FROM sessions WHERE agent = ? AND external_id = ?"),
      insertSession: db.prepare(
        "INSERT INTO sessions (agent, external_id, cwd, cwd_from_main, git_remote, project_status) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
      ),
      // A new cwd means a new root: the session's document capture is redone for it.
      updateSessionCwd: db.prepare(
        `UPDATE sessions SET cwd = ?, cwd_from_main = ?, project_status = ?, project_id = NULL, project_via = NULL, root = NULL,
           documents_captured_at = NULL WHERE id = ?`,
      ),
      deleteSessionDocs: db.prepare("DELETE FROM session_documents WHERE session_id = ?"),
      // Classification results are keyed by message, so they survive re-ingest; everything else is redone.
      invalidateDetections: db.prepare("DELETE FROM session_detections WHERE session_id = ? AND detector != 'repeated_correction'"),
      updateSessionRemote: db.prepare("UPDATE sessions SET git_remote = ? WHERE id = ? AND git_remote IS NULL"),
      sessionBounds: db.prepare(
        `UPDATE sessions SET started_at = (SELECT min(ts) FROM events WHERE session_id = ?1),
           last_event_at = (SELECT max(ts) FROM events WHERE session_id = ?1) WHERE id = ?1`,
      ),
      insertEvent: db.prepare(
        `INSERT INTO events (source_file_id, line_offset, seq, session_id, kind, ts, tool, call_id, dedupe_key, is_replay, path, start_line, end_line, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO UPDATE SET
           source_file_id = excluded.source_file_id, line_offset = excluded.line_offset, seq = excluded.seq,
           session_id = excluded.session_id, kind = excluded.kind, ts = excluded.ts, tool = excluded.tool,
           call_id = excluded.call_id, is_replay = 0, path = excluded.path, start_line = excluded.start_line,
           end_line = excluded.end_line, data = excluded.data,
           result_lines = NULL, result_evidence = NULL, result_error = NULL, exit_code = NULL, result_excerpt = NULL
         WHERE events.is_replay = 1 AND excluded.is_replay = 0`,
      ),
      replayOwner: db.prepare("SELECT session_id FROM events WHERE dedupe_key = ? AND is_replay = 1"),
      eventsByCall: db.prepare("SELECT id, session_id, kind, path, data FROM events WHERE call_id = ?"),
      // A session left with no events (its only file re-read empty) keeps nothing it was detected with.
      purgeEmptyFindings: db.prepare("DELETE FROM findings WHERE session_id = ?1 AND NOT EXISTS (SELECT 1 FROM events WHERE session_id = ?1)"),
      toolByCall: db.prepare("SELECT tool FROM events WHERE call_id = ? AND tool IS NOT NULL AND kind != 'tool_error' LIMIT 1"),
      applyResult: db.prepare("UPDATE events SET result_lines = ?, result_evidence = ?, result_error = ?, exit_code = ?, result_excerpt = ? WHERE id = ?"),
    };
  }

  allSourceFiles(): SourceFileRow[] {
    return this.statements.allFiles.all() as unknown as SourceFileRow[];
  }

  sourceFile(path: string, agent: Agent, role: TranscriptRole): SourceFileRow {
    return ((this.statements.fileByPath.get(path) as unknown as SourceFileRow | undefined) ??
      this.statements.insertFile.get(path, agent, role)) as unknown as SourceFileRow;
  }

  /** Drops the file's events and progress so it is read again from the start. */
  resetSourceFile(id: number) {
    this.statements.deleteFileEvents.run(id);
    this.statements.resetFile.run(id);
  }

  saveProgress(id: number, p: FileProgress, now: string) {
    this.statements.saveProgress.run(
      p.size,
      p.mtimeMs,
      p.inode,
      p.consumedOffset,
      p.parserVersion,
      JSON.stringify(p.state),
      p.parseErrors,
      JSON.stringify(p.filterCounts),
      p.sessionId,
      p.role,
      now,
      id,
    );
  }

  touchSourceFile(id: number, size: number, mtimeMs: number) {
    this.statements.touchFile.run(size, mtimeMs, id);
  }

  markGone(id: number, now: string) {
    this.statements.markGone.run(now, id);
  }

  markError(id: number, message: string) {
    this.statements.markError.run(message.slice(0, 1000), id);
  }

  /** The tool of a stored call (for results whose call was ingested in an earlier sweep). */
  toolOfCall(callId: string): string | null {
    return (this.statements.toolByCall.get(callId) as { tool: string } | undefined)?.tool ?? null;
  }

  /**
   * Finds or creates the transcript's session and applies the cwd rules: the main transcript's first
   * cwd wins over a subagent's; a cwd inside the provider run dir marks the session ignored.
   */
  ensureSession(agent: Agent, state: TranscriptState): { id: number; ignored: boolean } {
    const fromMain = state.role === "main";
    const statusFor = (cwd: string | null) => (cwd && this.isIgnoredCwd(cwd) ? "ignored" : "pending");
    const row = this.statements.sessionByKey.get(agent, state.externalId) as
      | { id: number; cwd: string | null; cwd_from_main: number; git_remote: string | null; project_status: string }
      | undefined;
    if (!row) {
      const inserted = this.statements.insertSession.get(agent, state.externalId, state.cwd, fromMain ? 1 : 0, state.gitRemote, statusFor(state.cwd)) as {
        id: number;
      };
      return { id: inserted.id, ignored: statusFor(state.cwd) === "ignored" };
    }
    let status = row.project_status;
    if (state.cwd && state.cwd !== row.cwd && (row.cwd === null || (fromMain && !row.cwd_from_main))) {
      status = statusFor(state.cwd);
      this.statements.updateSessionCwd.run(state.cwd, fromMain ? 1 : 0, status, row.id);
      this.statements.deleteSessionDocs.run(row.id);
    }
    if (state.gitRemote && !row.git_remote) this.statements.updateSessionRemote.run(state.gitRemote, row.id);
    return { id: row.id, ignored: status === "ignored" };
  }

  private isIgnoredCwd(cwd: string) {
    return cwd === this.ignoredCwdPrefix.slice(0, -1) || cwd.startsWith(this.ignoredCwdPrefix);
  }

  /**
   * After a session's events (or their results) changed: recomputes its first and last event time
   * and marks it for detection. A session with no events left is never detected again, so its
   * findings go now.
   */
  sessionChanged(id: number) {
    this.statements.sessionBounds.run(id);
    this.statements.invalidateDetections.run(id);
    this.statements.purgeEmptyFindings.run(id);
  }

  /**
   * Inserts one line's events; returns how many were stored (duplicates of other files are dropped)
   * and adds to `touched` every session that gained or lost events (a promoted replay moves an event).
   */
  insertEvents(
    sourceFileId: number,
    sessionId: number,
    lineOffset: number,
    drafts: EventDraft[],
    agent: Agent,
    touched: Set<number>,
  ): { inserted: number; invalid: number } {
    let inserted = 0;
    let invalid = 0;
    drafts.forEach((draft, seq) => {
      const { dedupeKey, replay, ...event } = draft;
      const parsed = NormalizedEvent.safeParse(event);
      if (!parsed.success) {
        invalid++;
        return;
      }
      const e = parsed.data;
      if (e.kind === "tool_error" && e.tool === null && e.callId) {
        e.tool = (this.statements.toolByCall.get(e.callId) as { tool: string } | undefined)?.tool ?? null;
      }
      const key = dedupeKey === null ? null : `${agent}:${dedupeKey}`;
      if (key !== null && !replay) {
        const owner = this.statements.replayOwner.get(key) as { session_id: number } | undefined;
        if (owner) touched.add(owner.session_id);
      }
      const path = "path" in e ? e.path : null;
      const startLine = e.kind === "read" ? e.startLine : null;
      const endLine = e.kind === "read" ? e.endLine : null;
      const result = this.statements.insertEvent.run(
        sourceFileId,
        lineOffset,
        seq,
        sessionId,
        e.kind,
        e.ts,
        e.tool,
        e.callId,
        key,
        replay ? 1 : 0,
        path,
        startLine,
        endLine,
        JSON.stringify(e),
      );
      inserted += Number(result.changes);
      if (result.changes > 0) touched.add(sessionId);
    });
    return { inserted, invalid };
  }

  /**
   * Joins a tool result to every stored event with its call ID, and adds the sessions owning them to
   * `touched`: a result can arrive sweeps after its call, and changes what detectors see.
   */
  applyResult(result: ToolResultDraft, touched: Set<number>) {
    const rows = this.statements.eventsByCall.all(result.callId) as Array<{ id: number; session_id: number; kind: string; path: string | null; data: string }>;
    for (const row of rows) {
      if (row.kind === "tool_error") continue;
      touched.add(row.session_id);
      const data = JSON.parse(row.data) as { exact?: boolean; rangeShared?: boolean };
      const r = resultFor(
        { kind: row.kind as EventKind, path: row.path, exact: data.exact ?? false, rangeShared: data.rangeShared ?? false },
        result,
      );
      this.statements.applyResult.run(r.resultLines, r.evidence, r.resultError === null ? null : r.resultError ? 1 : 0, r.exitCode, r.resultExcerpt, row.id);
    }
  }
}
