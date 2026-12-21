import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startCore } from "@tripup/core";
import { createMcpServer } from "../src/mcp.ts";
import type { Context } from "../src/context.ts";
import { fakeProviders, fixture, gitRepo, tempDir, write } from "../../../packages/core/test/helpers.ts";

const TOOLS = ["file_usage", "get_fix", "get_tripup", "list_followups", "list_scopes", "list_tripups", "propose_fix", "skill_usage"];

describe("tripup mcp", () => {
  it("lists its tools with input schemas and answers list_tripups and get_tripup from a core on a temp data dir", async () => {
    const home = tempDir();
    gitRepo(join(home, "repo"));
    const skill = join(home, ".agents", "skills", "demo", "SKILL.md");
    write(skill, "# Demo\nline 2\n");
    write(join(home, ".claude", "projects", "-repo", "5e55a0b1-1111-4111-8111-111111111111.jsonl"), fixture("claude/main.jsonl", home));
    const dataDir = tempDir();
    const coreOptions = { providers: fakeProviders(), classify: false };
    const core = await startCore({ home, dataDir }, { watch: false, intervalMs: 0, initialSweep: false, ...coreOptions });
    await core.ingest.sweep();
    await core.close();

    // No core runs now: each tool call starts one in this process for the call.
    const ctx: Context = { dataDir, home, io: { stdout: () => {}, stderr: () => {}, interactive: false, confirm: async () => false }, coreOptions };
    const server = createMcpServer(ctx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(TOOLS);
      for (const tool of tools) {
        expect(tool.description!.length, tool.name).toBeGreaterThan(80);
        expect(tool.inputSchema.type).toBe("object");
      }
      expect(tools.find((tool) => tool.name === "propose_fix")!.description).toMatch(/NEVER applies/);
      expect(Object.keys(tools.find((tool) => tool.name === "list_tripups")!.inputSchema.properties ?? {})).toEqual(["scope", "detector", "limit"]);

      const listed = await client.callTool({ name: "list_tripups", arguments: { scope: "global" } });
      expect(listed.isError).toBeFalsy();
      const body = JSON.parse((listed.content as Array<{ text: string }>)[0]!.text) as { total: number; tripups: Array<{ key: string; subject: string }> };
      expect(body.total).toBe(1);
      expect(body.tripups[0]!.subject).toBe(skill);

      const detail = await client.callTool({ name: "get_tripup", arguments: { key: body.tripups[0]!.key.slice(0, 6) } });
      expect(JSON.parse((detail.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ detector: "read_past_end", evidence: [expect.objectContaining({ path: skill })] });

      // propose_fix takes the roll-up member and passes it to the core (which checks it before any provider).
      expect(Object.keys(tools.find((tool) => tool.name === "propose_fix")!.inputSchema.properties ?? {})).toEqual(["key", "escalateFrom", "member"]);
      const member = await client.callTool({ name: "propose_fix", arguments: { key: body.tripups[0]!.key, member: "/not/a/member" } });
      expect(member.isError).toBe(true);
      expect((member.content as Array<{ text: string }>)[0]!.text).toMatch(/^bad_request: "\/not\/a\/member" is not a member/);

      const missing = await client.callTool({ name: "get_fix", arguments: { id: 99 } });
      expect(missing.isError).toBe(true);
      expect((missing.content as Array<{ text: string }>)[0]!.text).toMatch(/^not_found: /);

      // Invalid input is rejected by the zod schema before reaching the core.
      const invalid = await client.callTool({ name: "get_fix", arguments: { id: "seven" } });
      expect(invalid.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
