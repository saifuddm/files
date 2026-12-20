import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { execCommandLiterals } from "../src/ingest/codex.ts";
import { fixture, gitRepo, newSweeper, tempDir, write } from "./helpers.ts";

const MAIN = "01a20000-0000-7000-8000-00000000c0de";
const FALLBACK = "01a1f93e-79a0-7080-8a4d-b254edccaf7b";

function codexHome() {
  const home = tempDir();
  gitRepo(join(home, "repo"), "git@github.com:me/repo.git");
  const day = join(home, ".codex", "sessions", "2026", "12", "02");
  write(join(day, `rollout-2026-12-02T09-00-00-${MAIN}.jsonl`), fixture("codex/command-items.jsonl", home));
  write(
    join(day, "rollout-2026-12-02T09-10-00-01a20000-0000-7000-8000-000000000005.jsonl.zst"),
    zstdCompressSync(Buffer.from(fixture("codex/subagent.jsonl", home))),
  );
  write(join(home, ".codex", "archived_sessions", `rollout-2026-11-20T08-00-00-${FALLBACK}.jsonl`), fixture("codex/fallback.jsonl", home));
  return home;
}

const readsOf = (all: ReturnType<typeof newSweeper>["all"], session: string) =>
  all(
    `SELECT e.path, e.start_line, e.end_line, e.result_lines, e.result_evidence, json_extract(e.data, '$.via') AS via
     FROM events e JOIN sessions s ON s.id = e.session_id WHERE s.external_id = ? AND e.kind = 'read' ORDER BY e.ts, e.id`,
    session,
  );

describe("Codex adapter", () => {
  it("groups a zstd subagent transcript into its parent session and drops replayed history", async () => {
    const home = codexHome();
    const { sweeper, all } = newSweeper(home);
    const { stats } = await sweeper.sweep();
    expect(stats.filesFailed).toBe(0);
    expect(stats.parseErrors).toBe(0);
    expect(all("SELECT external_id, cwd, project_status, git_remote FROM sessions ORDER BY external_id")).toEqual([
      { external_id: FALLBACK, cwd: join(home, "repo"), project_status: "resolved", git_remote: null },
      { external_id: MAIN, cwd: join(home, "repo"), project_status: "resolved", git_remote: "git@github.com:me/repo.git" },
    ]);
    expect(all("SELECT role FROM source_files WHERE path LIKE '%.zst'")).toEqual([{ role: "subagent" }]);

    const kinds = all(
      `SELECT e.kind, count(*) AS n FROM events e JOIN sessions s ON s.id = e.session_id WHERE s.external_id = ? GROUP BY e.kind ORDER BY e.kind`,
      MAIN,
    );
    expect(kinds).toEqual([
      { kind: "assistant_end", n: 1 },
      { kind: "compaction", n: 1 },
      { kind: "edit", n: 1 },
      { kind: "exec", n: 4 },
      { kind: "read", n: 3 },
      { kind: "search", n: 1 },
      { kind: "skill_load", n: 1 },
      { kind: "user_message", n: 1 },
    ]);
    const filters = all<{ filter_counts: string }>("SELECT filter_counts FROM source_files ORDER BY path").map((r) => JSON.parse(r.filter_counts));
    expect(filters).toContainEqual({ t3_injected: 1 });
    expect(filters).toContainEqual({ subagent_prompt: 1 });
  });

  it("uses command items, not the exec JavaScript, when the file has them", async () => {
    const home = codexHome();
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(all("SELECT call_id FROM events WHERE kind = 'exec' AND call_id LIKE 'call_js%'")).toEqual([]);
    expect(readsOf(all, MAIN)).toEqual([
      { path: join(home, "repo", ".agents", "skills", "demo", "SKILL.md"), start_line: 1, end_line: 40, result_lines: 3, result_evidence: "ok", via: "shell:sed" },
      { path: join(home, "repo", "docs", "guide.md"), start_line: 300, end_line: 320, result_lines: 0, result_evidence: "empty", via: "shell:sed" },
      { path: join(home, "repo", "docs", "nope.md"), start_line: null, end_line: null, result_lines: 1, result_evidence: "missing", via: "shell:cat" },
    ]);
    expect(all("SELECT path, json_extract(data, '$.via') AS via FROM events WHERE kind = 'edit'")).toContainEqual({
      path: join(home, "repo", "src", "a.ts"),
      via: "FileChange",
    });
  });

  it("parses literal exec_command calls in files without command items", async () => {
    const home = codexHome();
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(readsOf(all, FALLBACK)).toEqual([
      { path: join(home, "repo", "src", "a.ts"), start_line: 10, end_line: 20, result_lines: null, result_evidence: "ok", via: "shell:nl|sed" },
      { path: join(home, "repo", "README.md"), start_line: 1, end_line: 5, result_lines: null, result_evidence: "ok", via: "shell:head" },
      { path: join(home, "repo", "README.md"), start_line: null, end_line: null, result_lines: null, result_evidence: "ok", via: "shell:cat" },
    ]);
    const execs = all<{ parsed: number; command: string }>(
      `SELECT json_extract(e.data, '$.parsed') AS parsed, json_extract(e.data, '$.command') AS command FROM events e
       JOIN sessions s ON s.id = e.session_id WHERE s.external_id = ? AND e.kind = 'exec' ORDER BY e.id`,
      FALLBACK,
    );
    expect(execs.map((e) => e.parsed)).toEqual([1, 1, 0, 1]);
    expect(execs[2]!.command).toContain("${dir}");
    expect(all("SELECT call_id, tool FROM events WHERE kind = 'tool_error'")).toEqual([{ call_id: "call_fb_2", tool: "exec" }]);
    expect(all("SELECT path FROM events WHERE kind = 'edit' AND json_extract(data, '$.via') = 'apply_patch'")).toEqual([
      { path: join(home, "repo", "src", "b.ts") },
    ]);
  });
});

describe("execCommandLiterals", () => {
  it("reads JSON-style and JS-style literal objects", () => {
    expect(execCommandLiterals('await tools.exec_command({"cmd":"cat \\"a b\\".md","workdir":"/r"})')).toEqual([{ cmd: 'cat "a b".md', workdir: "/r" }]);
    expect(execCommandLiterals("tools.exec_command({cmd: 'sed -n \\'1,2p\\' f', yield_time_ms: 10})")).toEqual([{ cmd: "sed -n '1,2p' f", workdir: undefined }]);
    expect(execCommandLiterals("tools.exec_command({ cmd: `rg x\nsrc` })")).toEqual([{ cmd: "rg x\nsrc", workdir: undefined }]);
  });

  it("returns a null cmd for anything that is not a literal", () => {
    expect(execCommandLiterals("tools.exec_command({cmd: `cat ${f}`})")).toEqual([{ cmd: null, workdir: undefined }]);
    expect(execCommandLiterals("tools.exec_command(args)")).toEqual([{ cmd: null, workdir: null }]);
    expect(execCommandLiterals("tools.exec_command({cmd: base + '/x'})")).toEqual([{ cmd: null, workdir: undefined }]);
    expect(execCommandLiterals("text(ALL_TOOLS)")).toEqual([]);
    // Shorthand and spread properties are present but not literals: the cwd is unknown, not the session's.
    expect(execCommandLiterals("tools.exec_command({cmd, workdir})")).toEqual([{ cmd: null, workdir: null }]);
    expect(execCommandLiterals("tools.exec_command({cmd: 'cat a.md', workdir})")).toEqual([{ cmd: "cat a.md", workdir: null }]);
    expect(execCommandLiterals("tools.exec_command({cmd: 'cat a.md', ...opts})")).toEqual([{ cmd: "cat a.md", workdir: null }]);
  });

  it("needs the whole value to be one literal and tells an absent workdir from a dynamic one", () => {
    expect(execCommandLiterals("tools.exec_command({cmd: 'cat ' + f})")).toEqual([{ cmd: null, workdir: undefined }]);
    expect(execCommandLiterals("tools.exec_command({cmd: \"cat a\" + \"b\", workdir: '/r'})")).toEqual([{ cmd: null, workdir: "/r" }]);
    expect(execCommandLiterals("tools.exec_command({cmd: 'cat a', workdir: root + '/x'})")).toEqual([{ cmd: "cat a", workdir: null }]);
    expect(execCommandLiterals("tools.exec_command({cmd: 'cat a', workdir: dir})")).toEqual([{ cmd: "cat a", workdir: null }]);
  });
});

describe("Codex exec script failures", () => {
  it("records a failed script as a tool error in a file that logs command items", async () => {
    const home = tempDir();
    const id = "01a20000-0000-7000-8000-0000000000fa";
    const line = (ordinal: number, type: string, payload: Record<string, unknown>) =>
      JSON.stringify({ timestamp: `2026-12-02T09:00:0${ordinal}.000Z`, ordinal, type, payload });
    write(
      join(home, ".codex", "sessions", "2026", "12", "02", `rollout-2026-12-02T09-00-00-${id}.jsonl`),
      [
        line(0, "session_meta", { id, cwd: join(home, "repo"), thread_source: "user" }),
        line(1, "event_msg", {
          type: "item_completed",
          item: { type: "CommandExecution", id: "exec-1", command: ["/bin/zsh", "-lc", "true"], cwd: `file://${home}`, status: "completed", aggregated_output: "", exit_code: 0 },
        }),
        line(2, "response_item", { type: "custom_tool_call", call_id: "call_js", name: "exec", input: "await tools.exec_command({cmd: 'true'})" }),
        line(3, "response_item", { type: "custom_tool_call_output", call_id: "call_js", output: [{ type: "input_text", text: "Script failed\nTypeError: x is not a function" }] }),
      ].join("\n") + "\n",
    );
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(all("SELECT kind, tool, call_id FROM events ORDER BY kind")).toEqual([
      { kind: "exec", tool: "exec_command", call_id: "exec-1" },
      { kind: "tool_error", tool: "exec", call_id: "call_js" },
    ]);
  });
});
