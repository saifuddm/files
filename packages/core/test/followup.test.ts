import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../src/db/open.ts";
import { getFollowup, listFollowups } from "../src/followup/query.ts";
import { tempDir } from "./helpers.ts";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const APPLIED = "2026-12-10T00:00:00.000Z";
const day = (d: number, hour = 10) => `2026-12-${String(d).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00.000Z`;

/** Builds rows by hand: one project document (AGENTS.md), one global skill, and an applied fix for each. */
function fixture() {
  const db = openDatabase(join(tempDir(), "tripup.db"));
  db.exec(`
    INSERT INTO projects (id, root, name, created_at) VALUES (1, '/r', 'r', '2026-01-01');
    INSERT INTO documents (id, scope, project_id, path, rel_path, kind, first_observed_at) VALUES (1, 'project', 1, '/r/AGENTS.md', 'AGENTS.md', 'instructions', '2026-01-01');
    INSERT INTO documents (id, scope, path, rel_path, kind, skill_name, skill_dir, first_observed_at) VALUES (2, 'global', '/g/skills/x/SKILL.md', 'x', 'skill_file', 'x', '/g/skills/x', '2026-01-01');
    INSERT INTO source_files (id, path, agent, role) VALUES (1, '/log', 'claude', 'main');
    INSERT INTO findings (session_id, detector, detector_version, tripup_key, scope_project_id, subject, title, document_id, applicable, event_ids, first_ts, last_ts)
      VALUES (NULL, 'unused_skill', 1, 'unused', NULL, '/g/skills/x', 'Skill x unused', 2, 1, '[]', '2026-12-01', '2026-12-01');
  `);
  const fix = (id: number, key: string, detector: string, project: number | null, files: unknown[], kind = "doc_edit") => {
    db.prepare(
      "INSERT INTO fix_proposals (id, tripup_key, detector, scope_project_id, subject, status, provider, kind, prompt, created_at, updated_at) VALUES (?, ?, ?, ?, 's', 'applied', 'claude', ?, 'p', ?, ?)",
    ).run(id, key, detector, project, kind, APPLIED, APPLIED);
    const { id: applyId } = db.prepare("INSERT INTO applies (proposal_id, applied_at, files) VALUES (?, ?, ?) RETURNING id").get(id, APPLIED, JSON.stringify(files)) as { id: number };
    // As apply records them: the applied bytes of each file.
    for (const file of files as Array<{ path: string; appliedHash: string }>) db.prepare("INSERT INTO fix_versions (apply_id, path, hash) VALUES (?, ?, ?)").run(applyId, file.path, file.appliedHash);
  };
  fix(1, "loop", "reread_loop", 1, [{ path: "/r/AGENTS.md", newFile: false, backup: "b", baseHash: "H0", appliedHash: "H1" }]);
  fix(2, "unused", "unused_skill", null, [{ path: "/g/skills/x/SKILL.md", newFile: false, backup: "b", baseHash: "S0", appliedHash: "S1" }], "skill_description");
  let next = 1;
  /** A session in project 1 (or global, unassigned); `reads` touches the document; `tripped` adds a finding. */
  const session = (started: string, options: { project?: number | null; hash?: string; reads?: number | null; tripped?: boolean; lastEvent?: string } = {}) => {
    const id = next++;
    db.prepare("INSERT INTO sessions (id, agent, external_id, project_id, project_status, started_at, last_event_at) VALUES (?, 'claude', ?, ?, ?, ?, ?)").run(
      id,
      `s${id}`,
      options.project === undefined ? 1 : options.project,
      options.project === null ? "unassigned" : "resolved",
      started,
      options.lastEvent ?? started,
    );
    if (options.hash) db.prepare("INSERT INTO session_documents (session_id, document_id, hash, captured_at) VALUES (?, 1, ?, ?)").run(id, options.hash, started);
    const reads = options.reads === undefined ? 1 : options.reads;
    if (reads !== null) {
      const { id: eventId } = db
        .prepare("INSERT INTO events (source_file_id, line_offset, seq, session_id, kind, ts, data) VALUES (1, ?, 0, ?, 'read', ?, '{}') RETURNING id")
        .get(id, id, started) as { id: number };
      db.prepare("INSERT INTO document_touches (session_id, event_id, document_id) VALUES (?, ?, ?)").run(id, eventId, reads);
    }
    if (options.tripped) {
      db.prepare(
        "INSERT INTO findings (session_id, detector, detector_version, tripup_key, scope_project_id, subject, title, document_id, applicable, event_ids, first_ts, last_ts) VALUES (?, 'reread_loop', 1, 'loop', 1, '/r/AGENTS.md', 'Re-reads AGENTS.md', 1, 1, '[]', ?, ?)",
      ).run(id, started, started);
    }
    return id;
  };
  return { db, session, fix };
}

const followup = (db: Db, id: number) => getFollowup(db, id, 30, NOW)!;

describe("follow-up", () => {
  it("counts eligible sessions by the applied hash they saw, and says when no session has the fix yet", () => {
    const { db, session } = fixture();
    // Baseline: 10 sessions that read AGENTS.md, half tripped; one that did not read it; one before the 30-day window.
    for (let i = 0; i < 10; i++) session(day(1 + (i % 9)), { hash: "H0", tripped: i % 2 === 0 });
    session(day(2), { hash: "H0", reads: null });
    session("2026-11-01T00:00:00.000Z", { hash: "H0", tripped: true });

    // After apply, only a session on a branch without the fix.
    session(day(12), { hash: "H0" });
    expect(followup(db, 1)).toMatchObject({
      verdict: "not_merged",
      counts: { baselineEligible: 10, baselineTripped: 5, eligible: 0, tripped: 0, inScope: 1 },
    });

    // Sessions with the fix: one that read AGENTS.md (eligible), one that did not, and one not yet idle 30 minutes.
    const eligible = session(day(13), { hash: "H1" });
    session(day(14), { hash: "H1", reads: null });
    session(day(20, 11), { hash: "H1", lastEvent: "2026-12-20T11:45:00.000Z" });
    const result = followup(db, 1);
    expect(result).toMatchObject({
      verdict: "watching",
      baselineRate: 0.5,
      counts: { baselineEligible: 10, baselineTripped: 5, eligible: 1, tripped: 0, inScope: 3 },
      nextRung: null,
    });
    expect(result.sessions.filter((s) => s.phase === "after").map((s) => s.sessionId)).toEqual([eligible]);

    // Five more clean sessions with the fix: P(X ≤ 0 | n = 6, p0 = 0.5) = 1/64 < 0.10.
    for (let i = 0; i < 5; i++) session(day(15 + i), { hash: "H1" });
    expect(followup(db, 1)).toMatchObject({ verdict: "working", counts: { eligible: 6, tripped: 0 } });
    expect(listFollowups(db, { kind: "project", projectId: 1 }, 30, NOW).map((f) => f.proposalId)).toEqual([1]);
    expect(listFollowups(db, { kind: "project", projectId: 2 }, 30, NOW)).toEqual([]);
  });

  it("suggests the next rung of the ladder when the fix is failing", () => {
    const { db, session } = fixture();
    for (let i = 0; i < 10; i++) session(day(1 + (i % 9)), { hash: "H0", tripped: i < 5 });
    // p0/2 = 0.25: 3 of 4 tripped has P(X ≥ 3) = 13/256 < 0.10.
    for (let i = 0; i < 4; i++) session(day(11 + i), { hash: "H1", tripped: i < 3 });
    expect(followup(db, 1)).toMatchObject({ verdict: "failing", nextRung: "skill_edit" });
  });

  it("judges global fixes by session start time, and unused_skill by any touch after apply", () => {
    const { db, session } = fixture();
    session(day(11), { project: null, reads: null });
    expect(followup(db, 2)).toMatchObject({ verdict: "watching", counts: { inScope: 1 } });
    session(day(12), { project: null, reads: 2 });
    expect(followup(db, 2)).toMatchObject({ verdict: "working" });
  });

  it("keeps watching an unused_skill fix by its own document after the finding goes away", () => {
    const { db, session } = fixture();
    // The proposal stored its subject document; the scope-level finding is gone once the skill is touched.
    db.exec("UPDATE fix_proposals SET document_id = 2, title = 'Skill x unused' WHERE id = 2; DELETE FROM findings WHERE tripup_key = 'unused'");
    session(day(12), { project: null, reads: 2 });
    expect(followup(db, 2)).toMatchObject({ verdict: "working", title: "Skill x unused" });
  });

  it("counts no session as having a project fix until every file it wrote is in the session's documents", () => {
    const { db, session, fix } = fixture();
    // The fix also created /r/notes.md, which the catalog does not know yet.
    fix(3, "loop", "reread_loop", 1, [
      { path: "/r/AGENTS.md", newFile: false, backup: "b", baseHash: "H0", appliedHash: "H1" },
      { path: "/r/notes.md", newFile: true, backup: null, baseHash: null, appliedHash: "N1" },
    ]);
    for (let i = 0; i < 10; i++) session(day(1 + (i % 9)), { hash: "H0", tripped: i % 2 === 0 });
    session(day(13), { hash: "H1" });
    expect(followup(db, 3)).toMatchObject({ verdict: "not_merged", counts: { eligible: 0, inScope: 1 } });
  });
});
