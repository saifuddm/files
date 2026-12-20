import { appendFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Sweeper } from "../src/ingest/sweep.ts";
import { fixture, gitRepo, newSweeper, tempDir, write } from "./helpers.ts";

const SESSION = "5e55a0b1-1111-4111-8111-111111111111";

function claudeHome() {
  const home = tempDir();
  gitRepo(join(home, "repo"));
  write(join(home, "repo", "AGENTS.md"), "# Agents\n\nUse pnpm.\n");
  write(join(home, ".agents", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\n\n# Demo\n\n## Steps\n\n1. a\n2. b\n3. c\n");
  const project = join(home, ".claude", "projects", `-${home.replaceAll("/", "-")}-repo`);
  write(join(project, `${SESSION}.jsonl`), fixture("claude/main.jsonl", home));
  write(join(project, SESSION, "subagents", "agent-a1d66e7e442013061.jsonl"), fixture("claude/subagent.jsonl", home));
  return { home, project };
}

describe("Claude Code adapter", () => {
  it("ingests a main transcript and its subagent into one session", async () => {
    const { home } = claudeHome();
    const { sweeper, all, get } = newSweeper(home);
    const { stats } = await sweeper.sweep();

    expect(stats.filesIngested).toBe(2);
    expect(stats.parseErrors).toBe(0);
    expect(all("SELECT role FROM source_files ORDER BY role")).toEqual([{ role: "main" }, { role: "subagent" }]);
    expect(get("SELECT count(*) AS n FROM sessions")).toEqual({ n: 1 });
    expect(get("SELECT external_id, cwd, project_status, project_via, root FROM sessions")).toEqual({
      external_id: SESSION,
      cwd: join(home, "repo"),
      project_status: "resolved",
      project_via: "git",
      root: join(home, "repo"),
    });

    const kinds = Object.fromEntries(all<{ kind: string; n: number }>("SELECT kind, count(*) AS n FROM events GROUP BY kind").map((r) => [r.kind, r.n]));
    expect(kinds).toEqual({
      read: 4,
      exec: 2,
      skill_load: 2,
      user_message: 1,
      tool_error: 2,
      compaction: 1,
      assistant_end: 1,
      edit: 1,
    });
  });

  it("joins results to reads and derives evidence", async () => {
    const { home } = claudeHome();
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    const reads = all<Record<string, unknown>>(
      `SELECT tool, path, start_line, end_line, result_lines, result_evidence, json_extract(data, '$.exact') AS exact
       FROM events WHERE kind = 'read' ORDER BY ts`,
    );
    const skill = join(home, ".agents", "skills", "demo", "SKILL.md");
    expect(reads).toEqual([
      // The Read warning: the evidence, not the catalog, makes this past the end.
      { tool: "Read", path: skill, start_line: 130, end_line: 149, result_lines: 0, result_evidence: "past_end", exact: 1 },
      // Bash stdout has 3 lines; the result text appends "Shell cwd was reset", which must not count.
      { tool: "Bash", path: skill, start_line: 1, end_line: 3, result_lines: 3, result_evidence: "ok", exact: 1 },
      { tool: "Bash", path: join(home, "repo", "docs", "missing.md"), start_line: null, end_line: null, result_lines: null, result_evidence: "missing", exact: 1 },
      { tool: "Read", path: join(home, "repo", "AGENTS.md"), start_line: null, end_line: null, result_lines: 3, result_evidence: "ok", exact: 1 },
    ]);
    expect(all("SELECT exit_code, result_error FROM events WHERE kind = 'exec' ORDER BY ts")).toEqual([
      { exit_code: 0, result_error: 0 },
      { exit_code: 1, result_error: 1 },
    ]);
    expect(all("SELECT tool FROM events WHERE kind = 'tool_error' ORDER BY ts")).toEqual([{ tool: "Bash" }, { tool: "mcp__linear__get_issue" }]);
  });

  it("keeps only typed user text and counts the rest by reason", async () => {
    const { home } = claudeHome();
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(all("SELECT json_extract(data, '$.text') AS text FROM events WHERE kind = 'user_message'")).toEqual([
      { text: "read the demo skill and fix the flaky test" },
    ]);
    const counts = all<{ role: string; filter_counts: string }>("SELECT role, filter_counts FROM source_files ORDER BY role");
    expect(JSON.parse(counts[0]!.filter_counts)).toEqual({ meta: 1, slash_command: 2, t3_injected: 1, system: 1, compaction_summary: 1 });
    expect(JSON.parse(counts[1]!.filter_counts)).toEqual({ subagent_prompt: 1 });
    // `/pr-board` is a skill; `/compact` is built in.
    expect(all("SELECT json_extract(data, '$.name') AS name, json_extract(data, '$.via') AS via FROM events WHERE kind = 'skill_load' ORDER BY ts")).toEqual([
      { name: "demo", via: "Skill" },
      { name: "pr-board", via: "slash_command" },
    ]);
  });

  it("drops a replayed record in favor of the original, whichever file is read first", async () => {
    const { home } = claudeHome();
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    // The subagent file replays the Skill call (same uuid, `forkedFrom`); the original in the main file wins.
    expect(
      all(`SELECT f.role, e.is_replay FROM events e JOIN source_files f ON f.id = e.source_file_id
           WHERE e.kind = 'skill_load' AND json_extract(e.data, '$.via') = 'Skill'`),
    ).toEqual([{ role: "main", is_replay: 0 }]);
  });

  it("ignores Tripup's own provider sessions", async () => {
    const home = tempDir();
    const { sweeper, dataDir, all } = newSweeper(home);
    const runDir = join(dataDir, "provider-run");
    write(join(home, ".claude", "projects", "-run", `${SESSION}.jsonl`), fixture("claude/main.jsonl", home).replaceAll(`${home}/repo`, runDir));
    await sweeper.sweep();
    expect(all("SELECT project_status FROM sessions")).toEqual([{ project_status: "ignored" }]);
    expect(all("SELECT count(*) AS n FROM events")).toEqual([{ n: 0 }]);
  });

  it("captures the project documents at the session's root", async () => {
    const { home } = claudeHome();
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(
      all("SELECT d.rel_path, sd.hash = d.current_hash AS same FROM session_documents sd JOIN documents d ON d.id = sd.document_id"),
    ).toEqual([{ rel_path: "AGENTS.md", same: 1 }]);
  });
});

describe("Claude Code adapter, records across files and sweeps", () => {
  const record = (fields: Record<string, unknown>) => JSON.stringify({ isSidechain: false, cwd: "{{CWD}}", ...fields });
  const read = (uuid: string, ts: string, extra: Record<string, unknown> = {}) =>
    record({
      type: "assistant",
      uuid,
      timestamp: ts,
      message: { id: `msg-${uuid}`, role: "assistant", content: [{ type: "tool_use", id: `toolu-${uuid}`, name: "Read", input: { file_path: "/x/AGENTS.md" } }] },
      ...extra,
    });

  it("drops a fork's copies of the original's records (regenerated UUIDs) and keeps session bounds to stored events", async () => {
    const home = tempDir();
    const dir = join(home, ".claude", "projects", "-repo");
    const original = "aaaaaaaa-0000-4000-8000-000000000001";
    const fork = "bbbbbbbb-0000-4000-8000-000000000002";
    write(join(dir, `${original}.jsonl`), read("orig-1", "2026-12-01T10:00:00.000Z") + "\n");
    write(
      join(dir, `${fork}.jsonl`),
      [
        read("fork-copy-1", "2026-12-01T10:00:00.000Z", { forkedFrom: { sessionId: original, messageUuid: "orig-1" } }),
        read("fork-own-1", "2026-12-05T10:00:00.000Z"),
      ].join("\n") + "\n",
    );
    // The fork is newer, so it is ingested first and its copy is promoted away when the original arrives.
    utimesSync(join(dir, `${original}.jsonl`), new Date("2026-12-01"), new Date("2026-12-01"));
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(all("SELECT s.external_id, e.is_replay FROM events e JOIN sessions s ON s.id = e.session_id WHERE e.kind = 'read' ORDER BY e.ts")).toEqual([
      { external_id: original, is_replay: 0 },
      { external_id: fork, is_replay: 0 },
    ]);
    expect(all("SELECT external_id, started_at FROM sessions ORDER BY external_id")).toEqual([
      { external_id: original, started_at: "2026-12-01T10:00:00.000Z" },
      { external_id: fork, started_at: "2026-12-05T10:00:00.000Z" },
    ]);
  });

  it("knows a call's tool from the stored events when its result arrives after the worker forgot it", async () => {
    const home = tempDir();
    const path = join(home, ".claude", "projects", "-repo", `${SESSION}.jsonl`);
    const bash = record({
      type: "assistant",
      uuid: "a-bash",
      timestamp: "2026-12-01T10:00:00.000Z",
      message: { id: "m1", role: "assistant", content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: { command: "cat /x/empty.md" } }] },
    });
    write(path, bash + "\n");
    const { sweeper, dataDir, all } = newSweeper(home);
    await sweeper.sweep();
    appendFileSync(
      path,
      record({
        type: "user",
        uuid: "u-res",
        timestamp: "2026-12-01T10:00:01.000Z",
        message: { role: "user", content: [{ tool_use_id: "toolu_bash", type: "tool_result", content: "", is_error: false }] },
        toolUseResult: { stdout: "", stderr: "" },
      }) + "\n",
    );
    const fresh = new Sweeper({ home, dataDir });
    try {
      await fresh.sweep();
    } finally {
      fresh.close();
    }
    expect(all("SELECT kind, result_lines, exit_code, result_evidence FROM events ORDER BY kind")).toEqual([
      { kind: "exec", result_lines: null, exit_code: 0, result_evidence: null },
      { kind: "read", result_lines: 0, exit_code: null, result_evidence: "empty" },
    ]);
  });

  it("keeps only the user's words from a message with quoted assistant text", async () => {
    const home = tempDir();
    const citations = JSON.stringify([
      { id: "assistant-quote-1", citation: { text: "The assistant said this.", comment: "this is wrong, use pnpm" } },
    ]);
    const text = `[assistant-quote-1] \nplease fix it\n\n<assistant_citations>\nThe following citations refer to earlier assistant responses.\n${citations}\n</assistant_citations>`;
    write(
      join(home, ".claude", "projects", "-repo", `${SESSION}.jsonl`),
      record({ type: "user", uuid: "u-1", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: [{ type: "text", text }] } }) + "\n",
    );
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(all("SELECT json_extract(data, '$.text') AS text FROM events WHERE kind = 'user_message'")).toEqual([
      { text: "please fix it\n\nthis is wrong, use pnpm" },
    ]);
  });
});
