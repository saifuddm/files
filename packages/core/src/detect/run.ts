import type { Agent, ReadEvidence } from "@tripup/contracts";
import { scopeKey } from "@tripup/contracts";
import { transaction, type Db } from "../db/open.ts";
import { statOrNull } from "../fs.ts";
import { generateJson, ProviderError } from "../providers/index.ts";
import type { SettingsStore } from "../settings.ts";
import { CatalogIndex, type Skill } from "./catalog-index.ts";
import {
  ClassifyOutput,
  classifyPrompt,
  classifyRequest,
  clusterCorrections,
  correctionCandidates,
  correctionsFromOutput,
  misledByFileFindings,
  type BlamedCorrection,
  type CorrectionCluster,
  type StoredCorrection,
} from "./corrections.ts";
import { TrackedFiles } from "./blamable.ts";
import { fileOfEvent, loadedFiles, placeOfRow, placeOfSession, projectFiles, snippetReader } from "./session-files.ts";
import { DETECTOR_VERSIONS, detectSession, SESSION_DETECTORS, tripupKey, type DetectEnv, type DetectEvent, type FindingDraft } from "./detectors.ts";
import { UNUSED_SKILL_WINDOW_DAYS, unusedSkillFindings } from "./unused-skill.ts";
import { isAcknowledged } from "../acks.ts";

/**
 * Detection in the ingest worker, after each sweep (docs/ARCHITECTURE.md, Detectors). Sessions idle
 * for 30 minutes whose detection is missing, from an older detector version, or older than their
 * last event are detected again; each session's findings and touches are replaced in one
 * transaction. Scope-level unused_skill findings are recomputed every pass. repeated_correction
 * classifies a bounded number of sessions per pass with the `detect` provider.
 */

export const IDLE_MS = 30 * 60 * 1000;
const BATCH_SESSIONS = 100;
/** Classification calls per pass, newest sessions first, so ingest is never starved for long. */
export const CLASSIFY_PER_PASS = 20;
/** A failed classification is retried after this long. */
const CLASSIFY_RETRY_MS = 6 * 60 * 60 * 1000;

export interface DetectionStats {
  sessionsDetected: number;
  sessionsClassified: number;
  classificationsFailed: number;
}

export interface DetectionOptions {
  now?: () => number;
  classifyPerPass?: number;
}

type EventRow = { id: number; source_file_id: number; kind: string; ts: string; path: string | null; start_line: number | null; end_line: number | null; result_evidence: string | null; call_id: string | null; dedupe_key: string | null; data: string };

export class Detection {
  private readonly db: Db;
  private readonly env: DetectEnv;
  private readonly settings: SettingsStore;
  private readonly now: () => number;
  private readonly classifyPerPass: number;

  constructor(db: Db, env: DetectEnv, settings: SettingsStore, options: DetectionOptions = {}) {
    this.db = db;
    this.env = env;
    this.settings = settings;
    this.now = options.now ?? Date.now;
    this.classifyPerPass = options.classifyPerPass ?? CLASSIFY_PER_PASS;
  }

  /** `signal` aborts classification between and during provider calls (the core is stopping). */
  async run(signal?: AbortSignal): Promise<DetectionStats> {
    const index = CatalogIndex.load(this.db);
    const sessionsDetected = this.detectSessions(index);
    this.detectUnusedSkills(index);
    const classified = await this.classify(index, signal);
    // Every pass: a blamed file joins the catalog on the sweep after its correction, and its findings then link to it.
    this.detectMisledByFile();
    return { sessionsDetected, ...classified };
  }

  private idleBefore() {
    return new Date(this.now() - IDLE_MS).toISOString();
  }

  private loadEvents(sessionId: number) {
    return loadSessionEvents(this.db, sessionId);
  }

  /** Per-session detectors for every idle session whose detection is stale. */
  private detectSessions(index: CatalogIndex): number {
    const detectors = SESSION_DETECTORS.map((name) => `'${name}:${DETECTOR_VERSIONS[name]}'`).join(", ");
    const pending = this.db
      .prepare(
        `SELECT s.id, s.agent, s.project_id, s.root, s.cwd, s.project_via, s.last_event_at, p.root AS project_root
         FROM sessions s LEFT JOIN projects p ON p.id = s.project_id
         WHERE s.project_status != 'ignored' AND s.last_event_at IS NOT NULL AND s.last_event_at <= ?
           AND (SELECT count(*) FROM session_detections d WHERE d.session_id = s.id AND d.last_event_at = s.last_event_at
                AND d.detector || ':' || d.version IN (${detectors})) < ${SESSION_DETECTORS.length}
         ORDER BY s.last_event_at DESC`,
      )
      .all(this.idleBefore()) as Array<{
      id: number;
      agent: Agent;
      project_id: number | null;
      root: string | null;
      cwd: string | null;
      project_via: string | null;
      last_event_at: string;
      project_root: string | null;
    }>;
    const deleteTouches = this.db.prepare("DELETE FROM document_touches WHERE session_id = ?");
    const deleteFileTouches = this.db.prepare("DELETE FROM file_touches WHERE session_id = ?");
    const insertFileTouch = this.db.prepare("INSERT OR IGNORE INTO file_touches (session_id, event_id, project_id, rel_path, kind) VALUES (?, ?, ?, ?, ?)");
    const insertTouch = this.db.prepare("INSERT OR IGNORE INTO document_touches (session_id, event_id, document_id, direct) VALUES (?, ?, ?, ?)");
    const deleteFindings = this.db.prepare(`DELETE FROM findings WHERE session_id = ? AND detector IN (${SESSION_DETECTORS.map((d) => `'${d}'`).join(", ")})`);
    const markDetected = this.markDetected();
    const insertFinding = this.insertFinding();
    for (let start = 0; start < pending.length; start += BATCH_SESSIONS) {
      const batch = pending.slice(start, start + BATCH_SESSIONS).map((session) => {
        // A deleted worktree has no root on record: infer it, so its paths still map to project documents.
        const place = placeOfRow(session);
        return { session, result: detectSession({ id: session.id, agent: session.agent, ...place, events: this.loadEvents(session.id) }, index, this.env) };
      });
      const now = new Date(this.now()).toISOString();
      transaction(this.db, () => {
        for (const { session, result } of batch) {
          deleteTouches.run(session.id);
          for (const touch of result.touches) insertTouch.run(session.id, touch.eventId, touch.documentId, touch.direct ? 1 : 0);
          deleteFileTouches.run(session.id);
          for (const touch of result.fileTouches) insertFileTouch.run(session.id, touch.eventId, session.project_id, touch.relPath, touch.kind);
          deleteFindings.run(session.id);
          for (const finding of result.findings) insertFinding(finding);
          for (const detector of SESSION_DETECTORS) markDetected.run(session.id, detector, DETECTOR_VERSIONS[detector], session.last_event_at, now, null, null);
        }
      });
    }
    return pending.length;
  }

  /** Scope-level: recomputed every pass, since the window moves with time. */
  private detectUnusedSkills(index: CatalogIndex) {
    const windowStart = new Date(this.now() - UNUSED_SKILL_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const counts = this.db
      .prepare("SELECT project_id, count(*) AS n FROM sessions WHERE project_status != 'ignored' AND started_at >= ? GROUP BY project_id")
      .all(windowStart) as Array<{ project_id: number | null; n: number }>;
    const total = counts.reduce((sum, row) => sum + row.n, 0);
    const byProject = new Map(counts.map((row) => [row.project_id, row.n]));
    const touched = new Set(
      (this.db
        .prepare("SELECT DISTINCT t.document_id FROM document_touches t JOIN sessions s ON s.id = t.session_id WHERE s.started_at >= ?")
        .all(windowStart) as Array<{ document_id: number }>).map((row) => row.document_id),
    );
    const findings = unusedSkillFindings(index, {
      windowStart,
      windowEnd: new Date(this.now()).toISOString(),
      sessionsInScope: (projectId) => (projectId === null ? total : (byProject.get(projectId) ?? 0)),
      touchedDocumentIds: touched,
      installedAt: (skill) => installedAt(skill),
    });
    const insertFinding = this.insertFinding();
    transaction(this.db, () => {
      this.db.prepare("DELETE FROM findings WHERE detector = 'unused_skill'").run();
      for (const finding of findings) insertFinding(finding);
    });
  }

  /** repeated_correction: classify a bounded batch of candidate sessions, then re-cluster their scopes. */
  private async classify(index: CatalogIndex, signal?: AbortSignal): Promise<Omit<DetectionStats, "sessionsDetected">> {
    const stats = { sessionsClassified: 0, classificationsFailed: 0 };
    if (this.classifyPerPass === 0 || signal?.aborted) return stats;
    const choice = await this.settings.resolve("detect");
    if (!choice) return stats;
    const version = DETECTOR_VERSIONS.repeated_correction;
    const pending = classificationSessions(this.db, { now: this.now(), pendingOnly: true });
    const markDetected = this.markDetected();
    const touchedScopes = new Set<number>();
    // Prompts leave this Mac only for scopes whose prompt the user has seen and acknowledged.
    const acknowledged = new Map<number, boolean>();
    const mayClassify = (projectId: number) => {
      if (choice.local) return true;
      let ok = acknowledged.get(projectId);
      if (ok === undefined) acknowledged.set(projectId, (ok = isAcknowledged(this.db, "detect", scopeKey({ kind: "project", projectId }), choice.provider.id)));
      return ok;
    };
    const tracked = new TrackedFiles();
    for (const session of pending) {
      if (signal?.aborted || stats.sessionsClassified + stats.classificationsFailed >= this.classifyPerPass) break;
      if (!mayClassify(session.project_id)) continue;
      const place = placeOfSession(this.db, session.id);
      const files = projectFiles(index, place, tracked);
      const candidates = correctionCandidates(this.loadEvents(session.id), fileOfEvent(index, place, files), loadedFiles(index, place, place.agent, files));
      const now = () => new Date(this.now()).toISOString();
      if (candidates.length === 0) {
        transaction(this.db, () => {
          this.db.prepare("DELETE FROM corrections WHERE session_id = ?").run(session.id);
          markDetected.run(session.id, "repeated_correction", version, session.last_event_at, now(), null, null);
        });
        touchedScopes.add(session.project_id);
        continue;
      }
      try {
        const request = classifyRequest(candidates, snippetReader(index, place, files));
        const { value, raw } = await generateJson(choice.provider, {
          prompt: request.prompt,
          schema: ClassifyOutput,
          model: choice.model,
          effort: "low",
          role: "detect",
          ...(signal ? { signal } : {}),
        });
        const corrections = correctionsFromOutput(value, candidates, request.shown);
        transaction(this.db, () => {
          this.db.prepare("DELETE FROM corrections WHERE session_id = ?").run(session.id);
          const insert = this.db.prepare(
            `INSERT OR IGNORE INTO corrections (session_id, message_key, rule, applies_tool, applies_pattern, source_rel, source_document_id, source_why, source_lines, source_quote)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const c of corrections) {
            const lines = !c.source
              ? null
              : c.source.loaded
                ? "loaded"
                : c.source.fromEnd !== null
                  ? `last ${c.source.fromEnd}`
                  : c.source.startLine !== null
                    ? `${c.source.startLine}-${c.source.endLine ?? "end"}`
                    : null;
            insert.run(session.id, c.messageKey, c.rule, c.tool, c.pattern, c.source?.relPath ?? null, c.source?.documentId ?? null, c.why, lines, c.quote);
          }
          markDetected.run(session.id, "repeated_correction", version, session.last_event_at, now(), null, raw.slice(0, 20_000));
        });
        stats.sessionsClassified++;
        touchedScopes.add(session.project_id);
      } catch (error) {
        if (signal?.aborted) break; // cancelled, not failed: classified again next run
        const raw = error instanceof ProviderError ? error.raw : null;
        markDetected.run(session.id, "repeated_correction", version, session.last_event_at, now(), (error as Error).message.slice(0, 1000), raw?.slice(0, 20_000) ?? null);
        stats.classificationsFailed++;
      }
    }
    for (const projectId of touchedScopes) this.clusterScope(projectId);
    return stats;
  }

  /**
   * Replaces a project's repeated_correction findings with a fresh clustering of its corrections. A
   * correction that blames a file stays in its rule's cluster too: blame is a model's judgment, and a
   * rule repeated across sessions is the stronger signal.
   */
  private clusterScope(projectId: number) {
    const corrections = this.db
      .prepare(
        `SELECT c.session_id, e.id AS event_id, e.ts, c.rule FROM corrections c
         JOIN sessions s ON s.id = c.session_id JOIN events e ON e.dedupe_key = c.message_key
         WHERE s.project_id = ?`,
      )
      .all(projectId) as Array<{ session_id: number; event_id: number; ts: string; rule: string }>;
    const stored: StoredCorrection[] = corrections.map((row) => ({ sessionId: row.session_id, scopeProjectId: projectId, eventId: row.event_id, ts: row.ts, rule: row.rule }));
    const existing = (this.db.prepare("SELECT id, rule, negated FROM correction_clusters WHERE project_id = ? ORDER BY id").all(projectId) as Array<{ id: number; rule: string; negated: number }>).map(
      (row): CorrectionCluster => ({ id: row.id, rule: row.rule, negated: row.negated === 1 }),
    );
    const { findings, created } = clusterCorrections(stored, existing);
    const insertFinding = this.insertFinding();
    transaction(this.db, () => {
      const insertCluster = this.db.prepare("INSERT INTO correction_clusters (project_id, rule, negated) VALUES (?, ?, ?)");
      for (const cluster of created) insertCluster.run(projectId, cluster.rule, cluster.negated ? 1 : 0);
      this.db.prepare("DELETE FROM findings WHERE detector = 'repeated_correction' AND scope_project_id = ?").run(projectId);
      for (const finding of findings) insertFinding(finding);
    });
  }

  /**
   * misled_by_file: one finding per (session, blamed file), recomputed every pass from the stored
   * corrections. A project file is its project's trip-up (subject: its project-relative path); a
   * global document is a global trip-up (subject: its path). Whether it can be fixed is decided when
   * the trip-up is read (the file may join the catalog, change, or go away later).
   */
  private detectMisledByFile() {
    const rows = this.db
      .prepare(
        `SELECT c.session_id, s.project_id, e.id AS event_id, e.ts, c.rule, c.source_why, c.source_rel,
                gd.id AS document_id, gd.read_only, gd.path AS global_path, gd.rel_path AS global_rel
         FROM corrections c
         JOIN sessions s ON s.id = c.session_id
         JOIN events e ON e.dedupe_key = c.message_key
         LEFT JOIN documents gd ON gd.id = c.source_document_id AND gd.gone_at IS NULL
         WHERE s.project_id IS NOT NULL AND (c.source_rel IS NOT NULL OR gd.id IS NOT NULL)`,
      )
      .all() as Array<{
      session_id: number;
      project_id: number;
      event_id: number;
      ts: string;
      rule: string;
      source_why: string | null;
      source_rel: string | null;
      document_id: number | null;
      read_only: number | null;
      global_path: string | null;
      global_rel: string | null;
    }>;
    const blamed = rows.map(
      (row): BlamedCorrection => ({
        sessionId: row.session_id,
        eventId: row.event_id,
        ts: row.ts,
        rule: row.rule,
        why: row.source_why,
        scopeProjectId: row.source_rel !== null ? row.project_id : null,
        subject: row.source_rel ?? row.global_path!,
        label: row.source_rel ?? `~/${row.global_rel}`,
        documentId: row.source_rel !== null ? null : row.document_id,
        applicable: row.source_rel !== null || row.read_only === 0,
      }),
    );
    const insertFinding = this.insertFinding();
    transaction(this.db, () => {
      this.db.prepare("DELETE FROM findings WHERE detector = 'misled_by_file'").run();
      for (const finding of misledByFileFindings(blamed)) insertFinding(finding);
    });
  }

  private markDetected() {
    return this.db.prepare(
      `INSERT INTO session_detections (session_id, detector, version, last_event_at, detected_at, error, raw_output) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (session_id, detector) DO UPDATE SET version = excluded.version, last_event_at = excluded.last_event_at,
         detected_at = excluded.detected_at, error = excluded.error, raw_output = excluded.raw_output`,
    );
  }

  private insertFinding() {
    const statement = this.db.prepare(
      `INSERT INTO findings (session_id, detector, detector_version, tripup_key, scope_project_id, subject, title, document_id, applicable, event_ids, first_ts, last_ts, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    return (finding: FindingDraft) =>
      statement.run(
        finding.sessionId,
        finding.detector,
        DETECTOR_VERSIONS[finding.detector],
        tripupKey(finding.detector, finding.scopeProjectId, finding.subject),
        finding.scopeProjectId,
        finding.subject,
        finding.title,
        finding.documentId,
        finding.applicable ? 1 : 0,
        JSON.stringify(finding.eventIds),
        finding.firstTs,
        finding.lastTs,
        finding.data === null ? null : JSON.stringify(finding.data),
      );
  }
}

/** A session's events in detection order: by transcript, then time, then id. */
export function loadSessionEvents(db: Db, sessionId: number): Array<DetectEvent & { dedupeKey: string | null }> {
  const rows = db
    .prepare(
      `SELECT id, source_file_id, kind, ts, path, start_line, end_line, result_evidence, call_id, dedupe_key, data
       FROM events WHERE session_id = ? ORDER BY source_file_id, ts, id`,
    )
    .all(sessionId) as unknown as EventRow[];
  return rows.map((row) => ({
    id: row.id,
    sourceFileId: row.source_file_id,
    kind: row.kind,
    ts: row.ts,
    path: row.path,
    startLine: row.start_line,
    endLine: row.end_line,
    evidence: row.result_evidence as ReadEvidence | null,
    callId: row.call_id,
    dedupeKey: row.dedupe_key,
    data: JSON.parse(row.data) as Record<string, unknown>,
  }));
}

/**
 * The sessions repeated_correction classifies, newest first: resolved, idle 30 minutes, with typed
 * user messages, and (`pendingOnly`) whose classification is missing, stale, or failed long enough
 * ago to retry. The classifier and the prompt preview both select through here.
 */
export function classificationSessions(
  db: Db,
  options: { now: number; pendingOnly: boolean; projectId?: number },
): Array<{ id: number; project_id: number; last_event_at: string }> {
  const params: Array<string | number> = [new Date(options.now - IDLE_MS).toISOString()];
  let pending = "";
  if (options.pendingOnly) {
    pending = "AND (d.session_id IS NULL OR d.version != ? OR d.last_event_at IS NOT s.last_event_at OR (d.error IS NOT NULL AND d.detected_at < ?))";
    params.push(DETECTOR_VERSIONS.repeated_correction, new Date(options.now - CLASSIFY_RETRY_MS).toISOString());
  }
  if (options.projectId !== undefined) params.push(options.projectId);
  return db
    .prepare(
      `SELECT s.id, s.project_id, s.last_event_at FROM sessions s
       LEFT JOIN session_detections d ON d.session_id = s.id AND d.detector = 'repeated_correction'
       WHERE s.project_status = 'resolved' AND s.last_event_at <= ?
         AND EXISTS (SELECT 1 FROM events e WHERE e.session_id = s.id AND e.kind = 'user_message')
         ${pending} ${options.projectId === undefined ? "" : "AND s.project_id = ?"}
       ORDER BY s.last_event_at DESC`,
    )
    .all(...params) as Array<{ id: number; project_id: number; last_event_at: string }>;
}

/**
 * The classification prompt shown before the first send for a project: the next session the
 * classifier would send (selected by `classificationSessions`, like the classifier), or, when every
 * session is classified, the newest one with candidate messages as an example of the same shape.
 * Null when the project has none.
 */
export function detectPromptSample(db: Db, projectId: number, now = Date.now()): string | null {
  const index = CatalogIndex.load(db);
  const tracked = new TrackedFiles();
  for (const pendingOnly of [true, false]) {
    for (const session of classificationSessions(db, { now, pendingOnly, projectId })) {
      const place = placeOfSession(db, session.id);
      const files = projectFiles(index, place, tracked);
      const candidates = correctionCandidates(loadSessionEvents(db, session.id), fileOfEvent(index, place, files), loadedFiles(index, place, place.agent, files));
      if (candidates.length > 0) return classifyPrompt(candidates, snippetReader(index, place, files));
    }
  }
  return null;
}

/** When a skill was first known to exist: Tripup's first observation, or the SKILL.md file's birth if earlier. */
function installedAt(skill: Skill): string | null {
  if (!skill.skillMd) return null;
  const born = statOrNull(skill.skillMd.path)?.birthtimeMs;
  const birth = born && born > 0 ? new Date(born).toISOString() : null;
  return birth && birth < skill.skillMd.firstObservedAt ? birth : skill.skillMd.firstObservedAt;
}
