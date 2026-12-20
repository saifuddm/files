import type { Agent, DetectorName, FixKind, Followup, FollowupDetail, FollowupSession, Scope } from "@tripup/contracts";
import type { Db } from "../db/open.ts";
import { IDLE_MS } from "../detect/run.ts";
import type { AppliedFile } from "../fixes/apply.ts";
import { nextRung } from "../fixes/prompt.ts";
import { scopeFilter } from "../tripups/query.ts";
import { MAX_WATCH_DAYS, verdict } from "./verdict.ts";

/**
 * Follow-up on applied fixes (docs/ARCHITECTURE.md, Follow-up), computed from findings, touches,
 * and session documents by query. A session after apply counts when it is idle 30 minutes, started
 * after the apply (and before a revert), and had the applied content: for project documents its
 * own captured hash of every file the fix wrote, for global documents its start time. The fix's
 * subject document is stored on the proposal, since its findings go away once the fix works.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

interface ApplyRow {
  proposal_id: number;
  tripup_key: string;
  detector: DetectorName;
  scope_project_id: number | null;
  subject: string;
  kind: FixKind;
  summary: string | null;
  applied_at: string;
  reverted_at: string | null;
  files: string;
  document_id: number | null;
  title: string | null;
}

interface SessionRow {
  id: number;
  agent: Agent;
  started_at: string;
  tripped: number;
  eligible: number;
  had_fix: number;
}

export function listFollowups(db: Db, scope: Scope | null, windowDays: number, now = Date.now()): Followup[] {
  return applies(db, scope, null).map((row) => compute(db, row, windowDays, now).followup);
}

export function getFollowup(db: Db, proposalId: number, windowDays: number, now = Date.now()): FollowupDetail | null {
  const row = applies(db, null, proposalId)[0];
  if (!row) return null;
  const { followup, sessions } = compute(db, row, windowDays, now);
  return { ...followup, sessions };
}

/** The latest apply of each applied (or reverted) proposal. */
function applies(db: Db, scope: Scope | null, proposalId: number | null): ApplyRow[] {
  const filter = scopeFilter(scope, "p.scope_project_id");
  return db
    .prepare(
      `SELECT p.id AS proposal_id, p.tripup_key, p.detector, p.scope_project_id, p.subject, p.kind, p.summary, a.applied_at, a.reverted_at, a.files,
         coalesce(p.document_id, (SELECT f.document_id FROM findings f WHERE f.tripup_key = p.tripup_key AND f.document_id IS NOT NULL LIMIT 1)) AS document_id,
         coalesce(p.title, (SELECT max(f.title) FROM findings f WHERE f.tripup_key = p.tripup_key)) AS title
       FROM fix_proposals p JOIN applies a ON a.id = (SELECT max(id) FROM applies WHERE proposal_id = p.id)
       WHERE ${filter.sql} ${proposalId === null ? "" : "AND p.id = ?"} ORDER BY a.applied_at DESC`,
    )
    .all(...filter.params, ...(proposalId === null ? [] : [proposalId])) as unknown as ApplyRow[];
}

/** SQL for "this session is eligible for the trip-up's detector" (the detector's eligibility predicate). */
function eligibleSql(detector: DetectorName): string {
  switch (detector) {
    case "read_past_end":
    case "reread_loop":
      // The session read the document.
      return `EXISTS (SELECT 1 FROM document_touches t JOIN events e ON e.id = t.event_id WHERE t.session_id = s.id AND t.document_id = :doc AND e.kind = 'read')`;
    case "missing_file":
    case "unused_skill":
      // The session touched the skill.
      return `EXISTS (SELECT 1 FROM document_touches t JOIN documents d ON d.id = t.document_id
                      WHERE t.session_id = s.id AND d.skill_dir = (SELECT skill_dir FROM documents WHERE id = :doc))`;
    case "repeated_correction":
      // Every session in the scope; the rule's own predicate is not modeled, so there is no verdict.
      return "1";
  }
}

function compute(db: Db, row: ApplyRow, windowDays: number, now: number): { followup: Followup; sessions: FollowupSession[] } {
  const scope: Scope = row.scope_project_id === null ? { kind: "global" } : { kind: "project", projectId: row.scope_project_id };
  const files = JSON.parse(row.files) as AppliedFile[];
  // Project documents the fix wrote: a session had the fix when its root held every applied hash.
  // A written file the catalog does not know yet (a new file before the next sweep) was in no
  // session's documents, so no session had the fix.
  const lookup = db.prepare("SELECT id FROM documents WHERE path = ? AND scope = 'project'");
  const projectTargets =
    scope.kind === "project"
      ? files.map((file) => {
          const doc = lookup.get(file.path) as { id: number } | undefined;
          return doc ? { id: doc.id, hash: file.appliedHash } : null;
        })
      : [];
  const hadFixSql =
    scope.kind === "global"
      ? "1"
      : projectTargets.length === 0 || projectTargets.some((t) => t === null)
        ? "0"
        : projectTargets.map((_, i) => `EXISTS (SELECT 1 FROM session_documents sd WHERE sd.session_id = s.id AND sd.document_id = :t${i} AND sd.hash = :h${i})`).join(" AND ");
  const params: Record<string, string | number | null> = {
    key: row.tripup_key,
    doc: row.document_id,
    applied: row.applied_at,
    baselineStart: new Date(Date.parse(row.applied_at) - windowDays * DAY_MS).toISOString(),
    end: row.reverted_at ?? "9999",
    idle: new Date(now - IDLE_MS).toISOString(),
    project: row.scope_project_id,
  };
  projectTargets.forEach((target, i) => {
    if (!target) return;
    params[`t${i}`] = target.id;
    params[`h${i}`] = target.hash;
  });
  const inScope = scope.kind === "global" ? "s.project_status != 'ignored'" : "s.project_id = :project";
  const statement = db.prepare(
    `SELECT s.id, s.agent, s.started_at,
         EXISTS (SELECT 1 FROM findings f WHERE f.session_id = s.id AND f.tripup_key = :key) AS tripped,
         ${eligibleSql(row.detector)} AS eligible,
         CASE WHEN s.started_at > :applied THEN ${hadFixSql} ELSE 0 END AS had_fix
       FROM sessions s
       WHERE ${inScope} AND s.started_at IS NOT NULL AND s.started_at >= :baselineStart AND s.started_at < :end
         AND (s.started_at < :applied OR s.last_event_at <= :idle)
       ORDER BY s.started_at`,
  );
  // Not every predicate uses every parameter (`:doc`, `:project`).
  statement.setAllowUnknownNamedParameters(true);
  const sessions = statement.all(params) as unknown as SessionRow[];

  const baseline = sessions.filter((s) => s.started_at < row.applied_at && s.eligible === 1);
  const after = sessions.filter((s) => s.started_at > row.applied_at);
  const eligibleAfter = after.filter((s) => s.eligible === 1 && s.had_fix === 1);
  const daysSinceApply = (Math.min(now, row.reverted_at ? Date.parse(row.reverted_at) : now) - Date.parse(row.applied_at)) / DAY_MS;
  const counts = {
    baselineEligible: baseline.length,
    baselineTripped: baseline.filter((s) => s.tripped === 1).length,
    eligible: eligibleAfter.length,
    tripped: eligibleAfter.filter((s) => s.tripped === 1).length,
    inScope: after.length,
  };
  const hadFix = after.filter((s) => s.had_fix === 1).length;

  let result: Pick<Followup, "verdict" | "baselineRate" | "pFewer" | "pMore" | "recurrences">;
  if (row.detector === "repeated_correction") {
    result = { verdict: null, baselineRate: null, pFewer: null, pMore: null, recurrences: after.filter((s) => s.tripped === 1).length };
  } else if (row.detector === "unused_skill") {
    // Scope-level: any touch after apply is the fix working.
    const touched = after.some((s) => s.eligible === 1);
    const state = touched ? "working" : daysSinceApply >= MAX_WATCH_DAYS ? "inconclusive" : "watching";
    result = { verdict: state, baselineRate: null, pFewer: null, pMore: null, recurrences: null };
  } else {
    result = { ...verdict({ ...counts, hadFix, daysSinceApply }), recurrences: null };
  }
  const squares: FollowupSession[] = [...baseline, ...eligibleAfter].map((s) => ({
    sessionId: s.id,
    agent: s.agent,
    startedAt: s.started_at,
    phase: s.started_at < row.applied_at ? "baseline" : "after",
    tripped: s.tripped === 1,
  }));
  return {
    followup: {
      proposalId: row.proposal_id,
      tripupKey: row.tripup_key,
      detector: row.detector,
      scope,
      title: row.title ?? row.summary ?? row.subject,
      kind: row.kind,
      appliedAt: row.applied_at,
      revertedAt: row.reverted_at,
      ...result,
      counts,
      nextRung: result.verdict === "failing" ? nextRung(row.kind) : null,
    },
    sessions: squares,
  };
}
