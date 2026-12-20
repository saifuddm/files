import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fixture, gitRepo, tempDir, write } from "../../../packages/core/test/helpers.ts";

/**
 * The esbuild bundle runs on its own: the ingest worker loads from `ingest-worker.mjs` next to it,
 * and `tripup mcp` speaks MCP over stdio. Logs come from a fixture home (HOME), data from a temp dir.
 */
describe("bundled CLI", () => {
  it("scans with its bundled ingest worker and serves MCP over stdio", { timeout: 60_000 }, async () => {
    const outdir = tempDir("tripup-bundle-");
    execFileSync(process.execPath, [join(import.meta.dirname, "..", "scripts", "build.ts"), "--outdir", outdir], { stdio: "pipe" });
    const bin = join(outdir, "tripup.mjs");

    const home = tempDir();
    gitRepo(join(home, "repo"));
    write(join(home, ".agents", "skills", "demo", "SKILL.md"), "# Demo\nline 2\n");
    write(join(home, ".claude", "projects", "-repo", "5e55a0b1-1111-4111-8111-111111111111.jsonl"), fixture("claude/main.jsonl", home));
    const env = { ...process.env, HOME: home, TRIPUP_DATA_DIR: tempDir() };

    const scan = spawnSync(bin, ["scan", "--json"], { env, encoding: "utf8" });
    expect(scan.stderr).toBe("");
    expect(scan.status).toBe(0);
    expect(JSON.parse(scan.stdout)).toMatchObject({ schemaVersion: 1, ok: true, data: { filesIngested: 1, filesFailed: 0 } });

    const human = spawnSync(bin, ["tripups"], { env, encoding: "utf8" });
    expect(human.status).toBe(0);
    expect(human.stderr).toMatch(/No Tripup core is running/);
    expect(human.stdout).toMatch(/read_past_end/);

    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env, stderr: "pipe" }));
    try {
      expect((await client.listTools()).tools).toHaveLength(7);
      const result = await client.callTool({ name: "list_tripups", arguments: {} });
      expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ total: 1 });
    } finally {
      await client.close();
    }
  });
});
