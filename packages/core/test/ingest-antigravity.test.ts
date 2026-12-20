import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { parseToolCall } from "../src/ingest/antigravity.ts";
import { discoverSources } from "../src/ingest/discover.ts";
import { gitRepo, newSweeper, tempDir, write } from "./helpers.ts";

// Minimal protobuf encoding, enough to build payloads shaped like Antigravity's step_type 132 rows.
const varint = (n: number): number[] => {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
};
const vfield = (no: number, value: number) => Buffer.from([...varint(no * 8), ...varint(value)]);
const bfield = (no: number, value: Buffer | string) => {
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([Buffer.from([...varint(no * 8 + 2), ...varint(bytes.length)]), bytes]);
};

const SECONDS = Date.parse("2026-12-03T12:00:00Z") / 1000;
function stepPayload(callId: string, tool: string, args: Record<string, unknown>) {
  const timestamp = Buffer.concat([vfield(1, SECONDS), vfield(2, 500)]);
  const call = Buffer.concat([bfield(1, callId), bfield(2, tool), bfield(3, JSON.stringify(args))]);
  return Buffer.concat([vfield(1, 132), vfield(4, 3), bfield(5, Buffer.concat([bfield(1, timestamp), bfield(4, call), bfield(6, Buffer.from([0x01, 0x11, 0xff]))]))]);
}

describe("Antigravity adapter", () => {
  it("decodes a tool call and its timestamp from a step payload", () => {
    expect(parseToolCall(stepPayload("call_1", "view_file", { AbsolutePath: "/a.md", StartLine: 3 }), "fallback")).toEqual({
      callId: "call_1",
      name: "view_file",
      args: { AbsolutePath: "/a.md", StartLine: 3 },
      ts: "2026-12-03T12:00:00.000Z",
    });
    expect(parseToolCall(Buffer.from([0xff, 0xff]), "fallback")).toBeNull();
  });

  it("reads a copy of the database and never touches the original's folder", async () => {
    const home = tempDir();
    gitRepo(join(home, "repo"));
    const dir = join(home, ".gemini", "antigravity-cli", "conversations");
    const path = join(dir, "03185225-4626-4a69-8e60-dbeb6f94deec.db");
    write(path, "");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, step_payload BLOB)");
    db.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY DEFAULT 'main', data BLOB)");
    const insert = db.prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)");
    insert.run(2, 132, stepPayload("call_69523", "view_file", { AbsolutePath: join(home, "repo", "AGENTS.md"), StartLine: 10, EndLine: 20 }));
    insert.run(3, 15, Buffer.from("not a tool call"));
    insert.run(4, 132, stepPayload("call_52302", "run_command", { CommandLine: "cat README.md", Cwd: join(home, "repo") }));
    insert.run(5, 132, stepPayload("call_1", "read_board", { since: 1 }));
    db.prepare("INSERT INTO trajectory_metadata_blob (data) VALUES (?)").run(bfield(1, bfield(3, `file://${join(home, "repo")}`)));
    db.close();
    const before = readdirSync(dir).sort();

    const { sweeper, all } = newSweeper(home);
    const { stats } = await sweeper.sweep();
    expect(stats.filesFailed).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(all("SELECT agent, cwd, project_status FROM sessions")).toEqual([{ agent: "antigravity", cwd: join(home, "repo"), project_status: "resolved" }]);
    expect(all("SELECT kind, path, start_line, end_line, ts, line_offset FROM events ORDER BY line_offset, seq")).toEqual([
      { kind: "read", path: join(home, "repo", "AGENTS.md"), start_line: 10, end_line: 20, ts: "2026-12-03T12:00:00.000Z", line_offset: 2 },
      { kind: "exec", path: null, start_line: null, end_line: null, ts: "2026-12-03T12:00:00.000Z", line_offset: 4 },
      { kind: "read", path: join(home, "repo", "README.md"), start_line: null, end_line: null, ts: "2026-12-03T12:00:00.000Z", line_offset: 4 },
    ]);
  });

  it("counts the -wal file in the database's fingerprint", () => {
    const home = tempDir();
    const path = join(home, ".gemini", "antigravity", "conversations", "c.db");
    write(path, "db");
    const before = discoverSources(home)[0]!;
    write(`${path}-wal`, "a commit");
    const after = discoverSources(home)[0]!;
    expect(after.size).toBe(before.size + "a commit".length);
  });
});
