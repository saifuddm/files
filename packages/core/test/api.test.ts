import { readFileSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApiError, createApiClient, type CoreEvent, type FixProposal } from "@tripup/contracts";
import { connectToCore, startCore } from "../src/index.ts";
import { fakeProvider, fakeProviders, fixture, gitRepo, tempDir, write } from "./helpers.ts";

const SKILL_TEXT = Array.from({ length: 12 }, (_, i) => (i === 0 ? "# Demo" : `line ${i + 1}`)).join("\n") + "\n";

/** A home whose Claude transcript reads ~/.agents/skills/demo/SKILL.md past its end (a read_past_end trip-up). */
async function coreWithTripup() {
  /** The fake claude's scripted replies; tests push onto it. */
  const replies: Array<string | Error> = [];
  const home = tempDir();
  gitRepo(join(home, "repo"));
  const skill = join(home, ".agents", "skills", "demo", "SKILL.md");
  write(skill, SKILL_TEXT);
  write(join(home, ".claude", "projects", "-repo", "5e55a0b1-1111-4111-8111-111111111111.jsonl"), fixture("claude/main.jsonl", home));
  const dataDir = tempDir();
  const claude = fakeProvider("claude", replies);
  const events: CoreEvent[] = [];
  const core = await startCore(
    { home, dataDir },
    { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders({ claude }), onEvent: (event) => events.push(event) },
  );
  const client = createApiClient({ baseUrl: core.url, token: core.info.token });
  await client.scan();
  return { home, dataDir, skill, core, client, claude, replies, events };
}

const fixReply = (skill: string, edits: Array<{ oldText: string; newText: string }>) =>
  JSON.stringify({ kind: "doc_edit", summary: "Say how long the skill is", rationale: "Agents read past the end.", changes: [{ path: skill, edits, newContent: null }] });

async function settled(client: ReturnType<typeof createApiClient>, id: number): Promise<FixProposal> {
  for (let i = 0; i < 200; i++) {
    const fix = await client.fix(id);
    if (fix.status !== "generating") return fix;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("fix never settled");
}

async function rejection(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

describe("HTTP API", () => {
  it("requires the bearer token and answers in the versioned envelope", async () => {
    const { core, client } = await coreWithTripup();
    try {
      for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: `Bearer ${core.info.token}x` }]) {
        const response = await fetch(`${core.url}/v1/status`, { headers });
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ schemaVersion: 1, ok: false, error: { code: "unauthorized", message: expect.any(String) } });
      }
      const events = await fetch(`${core.url}/v1/events`);
      expect(events.status).toBe(401);

      const ok = await fetch(`${core.url}/v1/status`, { headers: { authorization: `Bearer ${core.info.token}` } });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ schemaVersion: 1, ok: true, data: { pid: process.pid, counts: { tripups: 1 } } });

      const missing = await fetch(`${core.url}/v1/nope`, { headers: { authorization: `Bearer ${core.info.token}` } });
      expect(missing.status).toBe(404);
      expect((await rejection(client.tripups("project:x"))).code).toBe("bad_request");
      expect((await rejection(client.tripup("0000"))).code).toBe("not_found");
      expect((await rejection(client.call("updateSettings", { body: { effort: "extreme" } }))).code).toBe("bad_request");
    } finally {
      await core.close();
    }
  });

  it("writes core.json with mode 0600 for connectToCore, and removes it on close", async () => {
    const { core, dataDir } = await coreWithTripup();
    const path = join(dataDir, "core.json");
    try {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(core.info);
      const connected = connectToCore(dataDir);
      expect(connected?.info.port).toBe(core.info.port);
      expect((await connected!.client.status()).dataDir).toBe(dataDir);
    } finally {
      await core.close();
    }
    expect(existsSync(path)).toBe(false);
    expect(connectToCore(dataDir)).toBeNull();
  });

  it("lists the trip-up with evidence, and streams changes over SSE", async () => {
    const { core, client, skill } = await coreWithTripup();
    try {
      const [tripup] = await client.tripups();
      expect(tripup).toMatchObject({ detector: "read_past_end", scope: { kind: "global" }, subject: skill, agents: ["claude"], sessions: 1 });
      expect(await client.tripups("project:999")).toEqual([]);
      const detail = await client.tripup(tripup!.key);
      expect(detail.evidence[0]).toMatchObject({ agent: "claude", path: skill });

      const controller = new AbortController();
      const seen: CoreEvent[] = [];
      const stream = client.events((event) => {
        seen.push(event);
        if (event.type === "settings_updated") controller.abort();
      }, controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await client.updateSettings({ effort: "low" });
      await stream;
      expect(seen).toContainEqual({ type: "settings_updated" });
      expect((await client.settings()).effort).toBe("low");
    } finally {
      await core.close();
    }
  });
});

describe("fixes through the API", () => {
  it("shows the prompt and needs an acknowledgement before sending to a cloud provider; then generates, applies, and reverts", async () => {
    const { core, client, skill, claude, replies } = await coreWithTripup();
    try {
      await client.updateSettings({ fix: { provider: "claude", model: "sonnet" } });
      const [tripup] = await client.tripups();
      const key = tripup!.key;

      const preview = await client.fixPrompt(key);
      expect(preview).toMatchObject({ role: "fix", provider: "claude", model: "sonnet", local: false, acknowledged: false });
      expect(preview.prompt).toContain(skill);
      expect((await rejection(client.generateFix(key))).code).toBe("ack_required");
      expect(claude.prompts).toEqual([]);

      await client.acknowledge("fix", "global");
      expect((await client.fixPrompt(key)).acknowledged).toBe(true);

      // A reply whose oldText is ambiguous fails with the raw output kept.
      const ambiguous = fixReply(skill, [{ oldText: "line 1", newText: "x" }]);
      replies.push(ambiguous);
      const failed = await settled(client, (await client.generateFix(key)).id);
      expect(failed).toMatchObject({ status: "failed", rawOutput: `raw:${ambiguous}`, applicable: false });
      expect(failed.error).toMatch(/matches more than once/);
      expect(claude.prompts[0]).toBe(preview.prompt);

      replies.push(fixReply(skill, [{ oldText: "# Demo\n", newText: "# Demo\n\nThis file has 12 lines.\n" }]));
      const ready = await settled(client, (await client.generateFix(key)).id);
      expect(ready).toMatchObject({ status: "ready", kind: "doc_edit", applicable: true });
      expect(ready.changes[0]!.diff).toContain("+This file has 12 lines.");
      expect(readFileSync(skill, "utf8")).toBe(SKILL_TEXT);

      const applied = await client.applyFix(ready.id);
      expect(applied.status).toBe("applied");
      expect(readFileSync(skill, "utf8")).toBe(SKILL_TEXT.replace("# Demo\n", "# Demo\n\nThis file has 12 lines.\n"));
      const followup = await client.followup(ready.id);
      expect(followup).toMatchObject({ tripupKey: key, kind: "doc_edit", revertedAt: null });
      expect((await client.followups()).map((f) => f.proposalId)).toEqual([ready.id]);

      // Revert refuses when the file changed after apply, then works once it holds what apply wrote.
      const appliedText = readFileSync(skill, "utf8");
      writeFileSync(skill, `${appliedText}edited by hand\n`);
      expect((await rejection(client.revertFix(ready.id))).code).toBe("conflict");
      writeFileSync(skill, appliedText);
      expect((await client.revertFix(ready.id)).status).toBe("reverted");
      expect(readFileSync(skill, "utf8")).toBe(SKILL_TEXT);

      // Re-applying a reverted proposal works against the same base; a changed base refuses.
      writeFileSync(skill, `${SKILL_TEXT}more\n`);
      expect((await rejection(client.applyFix(ready.id))).message).toMatch(/changed since the fix was generated/);
      expect(readFileSync(skill, "utf8")).toBe(`${SKILL_TEXT}more\n`);
    } finally {
      await core.close();
    }
  });
});
