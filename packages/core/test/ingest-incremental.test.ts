import { appendFileSync, chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/open.ts";
import { claudeAdapter } from "../src/ingest/claude.ts";
import { completeLines } from "../src/ingest/lines.ts";
import { DB_FILE_NAME } from "../src/paths.ts";
import { fixture, gitRepo, newSweeper, tempDir, write } from "./helpers.ts";

const SESSION = "5e55a0b1-1111-4111-8111-111111111111";

function setup() {
  const home = tempDir();
  gitRepo(join(home, "repo"));
  const lines = fixture("claude/main.jsonl", home).split("\n").filter(Boolean);
  const path = join(home, ".claude", "projects", "-repo", `${SESSION}.jsonl`);
  return { home, lines, path };
}

const eventKeys = (all: ReturnType<typeof newSweeper>["all"]) =>
  all<{ k: string }>("SELECT kind || ':' || coalesce(dedupe_key, '') || ':' || coalesce(result_evidence, '') AS k FROM events ORDER BY k").map((r) => r.k);

describe("incremental ingest", () => {
  it("consumes only complete lines and picks up the rest of a partial line later", async () => {
    const { home, lines, path } = setup();
    const complete = lines.slice(0, 8).join("\n") + "\n";
    const partial = lines[8]!.slice(0, 40);
    write(path, complete + partial);
    const { sweeper, all, get } = newSweeper(home);
    await sweeper.sweep();
    expect(get("SELECT consumed_offset FROM source_files")).toEqual({ consumed_offset: Buffer.byteLength(complete) });
    const before = get<{ n: number }>("SELECT count(*) AS n FROM events").n;

    appendFileSync(path, lines[8]!.slice(40) + "\n" + lines.slice(9).join("\n") + "\n");
    const { stats } = await sweeper.sweep();
    expect(stats.filesIngested).toBe(1);
    expect(get<{ n: number }>("SELECT count(*) AS n FROM events").n).toBeGreaterThan(before);

    // The same file ingested in one pass gives exactly the same events.
    const fresh = newSweeper(home);
    await fresh.sweeper.sweep();
    expect(eventKeys(all)).toEqual(eventKeys(fresh.all));
    expect(get("SELECT parse_errors FROM source_files")).toEqual({ parse_errors: 0 });
  });

  it("joins a tool result that arrives in a later append", async () => {
    const { home, lines, path } = setup();
    // Lines up to the Read call (index 4), without its result (index 5).
    write(path, lines.slice(0, 5).join("\n") + "\n");
    const { sweeper, get } = newSweeper(home);
    await sweeper.sweep();
    expect(get("SELECT result_evidence FROM events WHERE call_id = 'toolu_read_past'")).toEqual({ result_evidence: null });
    appendFileSync(path, lines.slice(5).join("\n") + "\n");
    await sweeper.sweep();
    expect(get("SELECT result_evidence FROM events WHERE call_id = 'toolu_read_past'")).toEqual({ result_evidence: "past_end" });
  });

  it("detects a session again when a result for one of its calls arrives in a later sweep", async () => {
    const { home, lines, path } = setup();
    write(join(home, ".agents", "skills", "demo", "SKILL.md"), Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    // The Read call past the end (index 4) without its result: no finding yet.
    write(path, lines.slice(0, 5).join("\n") + "\n");
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(all("SELECT detector FROM findings WHERE session_id IS NOT NULL")).toEqual([]);
    // The result line adds no event, so the session's last event time does not move.
    appendFileSync(path, lines[5]! + "\n");
    await sweeper.sweep();
    expect(all("SELECT detector FROM findings WHERE session_id IS NOT NULL")).toEqual([{ detector: "read_past_end" }]);
  });

  it("drops the findings of a session left with no events after its file is re-read", async () => {
    const { home, lines, path } = setup();
    write(join(home, ".agents", "skills", "demo", "SKILL.md"), Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    write(path, lines.join("\n") + "\n");
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(all("SELECT detector FROM findings WHERE session_id IS NOT NULL")).toEqual([{ detector: "read_past_end" }]);
    // Truncated to a line with no events: re-read from the start, and the session has nothing left.
    writeFileSync(path, lines[0]! + "\n");
    await sweeper.sweep();
    expect(all("SELECT count(*) AS n FROM events")).toEqual([{ n: 0 }]);
    expect(all("SELECT detector FROM findings WHERE session_id IS NOT NULL")).toEqual([]);
  });

  it("re-reads a truncated file from the start and replaces its events", async () => {
    const { home, lines, path } = setup();
    write(path, lines.join("\n") + "\n");
    const { sweeper, get } = newSweeper(home);
    await sweeper.sweep();
    writeFileSync(path, lines.slice(0, 3).join("\n") + "\n");
    await sweeper.sweep();
    expect(get("SELECT count(*) AS n FROM events")).toEqual({ n: 1 }); // only the typed user message is left
    expect(get("SELECT consumed_offset FROM source_files")).toEqual({ consumed_offset: Buffer.byteLength(lines.slice(0, 3).join("\n") + "\n") });
  });

  it("keeps the events of a vanished file and marks it gone", async () => {
    const { home, lines, path } = setup();
    write(path, lines.join("\n") + "\n");
    const { sweeper, get } = newSweeper(home);
    await sweeper.sweep();
    const count = get<{ n: number }>("SELECT count(*) AS n FROM events").n;
    rmSync(path);
    const { stats } = await sweeper.sweep();
    expect(stats.filesGone).toBe(1);
    expect(get<{ n: number }>("SELECT count(*) AS n FROM events").n).toBe(count);
    expect(get<{ gone: number }>("SELECT gone_at IS NOT NULL AS gone FROM source_files").gone).toBe(1);
  });

  it("re-ingests a file whose parser version is out of date, without duplicates", async () => {
    const { home, lines, path } = setup();
    write(path, lines.join("\n") + "\n");
    const { sweeper, dataDir, all } = newSweeper(home);
    await sweeper.sweep();
    const before = eventKeys(all);
    const writer = openDatabase(join(dataDir, DB_FILE_NAME));
    writer.exec("UPDATE source_files SET parser_version = 0");
    writer.close();
    const { stats } = await sweeper.sweep();
    expect(stats.filesIngested).toBe(1);
    expect(eventKeys(all)).toEqual(before);
    expect(all("SELECT parser_version FROM source_files")).toEqual([{ parser_version: claudeAdapter.parserVersion }]);
  });

  it("skips files that did not change", async () => {
    const { home, lines, path } = setup();
    write(path, lines.join("\n") + "\n");
    const { sweeper } = newSweeper(home);
    await sweeper.sweep();
    const { stats } = await sweeper.sweep();
    expect(stats.filesIngested).toBe(0);
  });
});

describe("ingest failures", () => {
  it("fails a missing .zst file with an error instead of crashing", async () => {
    const lines = completeLines(join(tempDir(), "gone.jsonl.zst"), 0, true);
    await expect(lines.next()).rejects.toThrow(/ENOENT/);
  });

  it("retries a file that failed instead of treating it as read", async () => {
    const { home, lines, path } = setup();
    write(path, lines.join("\n") + "\n");
    chmodSync(path, 0o000);
    const { sweeper, get } = newSweeper(home);
    const failed = await sweeper.sweep();
    expect(failed.stats.filesFailed).toBe(1);
    chmodSync(path, 0o644);
    const { stats } = await sweeper.sweep();
    expect(stats.filesIngested).toBe(1);
    expect(get<{ n: number }>("SELECT count(*) AS n FROM events").n).toBeGreaterThan(1);
    expect(get("SELECT error FROM source_files")).toEqual({ error: null });
  });

  it("keeps a file's events when its re-read from the start fails", async () => {
    const { home, lines, path } = setup();
    write(path, lines.join("\n") + "\n");
    const { sweeper, get } = newSweeper(home);
    await sweeper.sweep();
    const count = get<{ n: number }>("SELECT count(*) AS n FROM events").n;
    writeFileSync(path, lines.slice(0, 3).join("\n") + "\n"); // truncated: must be re-read from the start
    chmodSync(path, 0o000);
    const { stats } = await sweeper.sweep();
    expect(stats.filesFailed).toBe(1);
    expect(get<{ n: number }>("SELECT count(*) AS n FROM events").n).toBe(count);
    chmodSync(path, 0o644);
    await sweeper.sweep();
    expect(get("SELECT count(*) AS n FROM events")).toEqual({ n: 1 });
  });
});
