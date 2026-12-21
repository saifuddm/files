import { readFileSync, realpathSync, statSync, existsSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commandExcerpt } from "../src/tripups/query.ts";
import { ApiError, createApiClient, type CoreEvent, type FixProposal } from "@tripup/contracts";
import { connectToCore, startCore } from "../src/index.ts";
import { execFileSync } from "node:child_process";
import { openDatabase } from "../src/db/open.ts";
import { DB_FILE_NAME } from "../src/paths.ts";
import { fakeProvider, fakeProviders, fixture, gitRepo, newSweeper, readThenCorrected, tempDir, write } from "./helpers.ts";

const SKILL_TEXT = Array.from({ length: 12 }, (_, i) => (i === 0 ? "# Demo" : `line ${i + 1}`)).join("\n") + "\n";

/** A home whose Claude transcript reads ~/.agents/skills/demo/SKILL.md past its end (a read_past_end trip-up). */
async function coreWithTripup(options: { hang?: boolean } = {}) {
  /** The fake claude's scripted replies; tests push onto it. */
  const replies: Array<string | Error> = [];
  const home = tempDir();
  gitRepo(join(home, "repo"));
  const skill = join(home, ".agents", "skills", "demo", "SKILL.md");
  write(skill, SKILL_TEXT);
  write(join(home, ".claude", "projects", "-repo", "5e55a0b1-1111-4111-8111-111111111111.jsonl"), fixture("claude/main.jsonl", home));
  const dataDir = tempDir();
  const claude = fakeProvider("claude", replies, options.hang ? { hang: true } : {});
  const codex = fakeProvider("codex", []);
  const events: CoreEvent[] = [];
  const core = await startCore(
    { home, dataDir },
    { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders({ claude, codex }), onEvent: (event) => events.push(event) },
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

/** A raw HTTP request (fetch cannot set Host), answering status, headers, and body. */
function raw(url: string, headers: Record<string, string>, method = "GET"): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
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

  it("refuses other Hosts and Origins, allows only the app's origins, and takes the token from the header only", async () => {
    const { core } = await coreWithTripup();
    const port = core.info.port;
    const auth = { authorization: `Bearer ${core.info.token}` };
    try {
      // DNS rebinding: a name that resolves to 127.0.0.1 is still the wrong Host.
      const rebound = await raw(`${core.url}/v1/status`, { ...auth, host: `evil.example:${port}` });
      expect(rebound.status).toBe(403);
      expect(JSON.parse(rebound.body)).toMatchObject({ ok: false, error: { code: "forbidden" } });
      expect((await raw(`${core.url}/v1/status`, { ...auth, host: `localhost:${port}` })).status).toBe(200);

      // Another web page, even with the token.
      const foreign = await raw(`${core.url}/v1/status`, { ...auth, origin: "https://evil.example" });
      expect(foreign.status).toBe(403);
      expect(foreign.headers["access-control-allow-origin"]).toBeUndefined();
      expect((await raw(`${core.url}/v1/status`, { origin: "https://evil.example", "access-control-request-method": "GET" }, "OPTIONS")).status).toBe(403);

      // The app's own origins get CORS for exactly that origin.
      for (const origin of ["http://127.0.0.1:5733", "tripup://app"]) {
        const preflight = await raw(`${core.url}/v1/status`, { origin, "access-control-request-method": "GET" }, "OPTIONS");
        expect(preflight.status).toBe(204);
        expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
        const ok = await raw(`${core.url}/v1/status`, { ...auth, origin });
        expect(ok.status).toBe(200);
        expect(ok.headers["access-control-allow-origin"]).toBe(origin);
      }

      // SSE takes the header too, never a query token.
      expect((await fetch(`${core.url}/v1/events?token=${core.info.token}`)).status).toBe(401);
      const stream = await fetch(`${core.url}/v1/events`, { headers: auth });
      expect(stream.status).toBe(200);
      await stream.body?.cancel();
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

      // Skills and docs: both reads of SKILL.md are direct reads from before Tripup first observed the
      // file. It has not changed since, so they are assumed to be of this version: the ranged read
      // (lines 1–3) lands on the section; the read past the end lands on none.
      const usageOf = async () => (await client.usage("global")).find((u) => u.document.path === skill)!;
      let usage = await usageOf();
      expect(usage.reads).toBe(2);
      expect(usage.sections.map((section) => section.reads)).toEqual([1]);
      expect(usage.readMapping).toEqual({ mapped: 2, assumed: 2, changedSince: 0, rangeUnknown: 0 });
      // Known to be this version: the same counts, none assumed.
      core.db.exec("UPDATE document_observations SET observed_at = '2026-11-01T00:00:00.000Z'");
      usage = await usageOf();
      expect(usage.sections.map((section) => section.reads)).toEqual([1]);
      expect(usage.readMapping).toEqual({ mapped: 2, assumed: 0, changedSince: 0, rangeUnknown: 0 });
      // A read whose line range is unknown is counted as such, not on a section.
      core.db.exec("UPDATE events SET data = json_set(data, '$.exact', json('false')) WHERE kind = 'read' AND start_line = 1");
      usage = await usageOf();
      expect(usage.sections.map((section) => section.reads)).toEqual([0]);
      expect(usage.readMapping).toEqual({ mapped: 1, assumed: 0, changedSince: 0, rangeUnknown: 1 });
      // Known to be another version: not mapped (file changed since).
      core.db.exec("UPDATE document_observations SET hash = 'older'");
      core.db.exec(`INSERT INTO document_observations (document_id, observed_at, hash) SELECT id, '2999-01-01T00:00:00.000Z', current_hash FROM documents WHERE path = '${skill}'`);
      usage = await usageOf();
      expect(usage.sections.map((section) => section.reads)).toEqual([0]);
      expect(usage.readMapping).toEqual({ mapped: 0, assumed: 0, changedSince: 2, rangeUnknown: 0 });
      // Unknown version of a file that has changed since Tripup first saw it: not mapped either.
      core.db.exec("UPDATE document_observations SET observed_at = '2998-01-01T00:00:00.000Z' WHERE hash = 'older'");
      usage = await usageOf();
      expect(usage.sections.map((section) => section.reads)).toEqual([0]);
      expect(usage.readMapping).toEqual({ mapped: 0, assumed: 0, changedSince: 2, rangeUnknown: 0 });

      const controller = new AbortController();
      const seen: CoreEvent[] = [];
      let opened: () => void = () => {};
      const open = new Promise<void>((resolve) => (opened = resolve));
      const stream = client.events(
        (event) => {
          seen.push(event);
          if (event.type === "settings_updated") controller.abort();
        },
        controller.signal,
        () => opened(),
      );
      // Subscribed once onOpen runs: nothing broadcast after it is missed.
      await open;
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
  it("binds an acknowledgement to the provider and prompt shape that were shown", async () => {
    const { core, client } = await coreWithTripup();
    try {
      await client.updateSettings({ fix: { provider: "claude", model: "sonnet" } });
      const [tripup] = await client.tripups();
      // Nothing shown yet: nothing to acknowledge.
      expect((await rejection(client.acknowledge("fix", "global"))).code).toBe("conflict");
      const shown = await client.fixPrompt(tripup!.key);
      expect(shown).toMatchObject({ provider: "claude", shape: "fix/3", acknowledged: false });
      // The provider changes after the prompt was shown: the acknowledgement is refused.
      await client.updateSettings({ fix: { provider: "codex", model: "m" } });
      expect((await rejection(client.acknowledge("fix", "global", shown))).code).toBe("conflict");
      expect((await rejection(client.acknowledge("fix", "global"))).code).toBe("conflict");
      const again = await client.fixPrompt(tripup!.key);
      expect((await rejection(client.acknowledge("fix", "global", { provider: "codex", shape: "fix/0" }))).code).toBe("conflict");
      expect(await client.acknowledge("fix", "global", again)).toMatchObject({ provider: "codex" });
      expect((await client.fixPrompt(tripup!.key)).acknowledged).toBe(true);
    } finally {
      await core.close();
    }
  });

  it("cancels a running generation on close, kills its provider call, and records it before the database closes", async () => {
    const { core, client, claude, events } = await coreWithTripup({ hang: true });
    await client.updateSettings({ fix: { provider: "claude", model: "sonnet" } });
    const [tripup] = await client.tripups();
    await client.fixPrompt(tripup!.key);
    await client.acknowledge("fix", "global");
    const proposal = await client.generateFix(tripup!.key);
    while (claude.prompts.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    await core.close();
    expect(claude.signals).toHaveLength(1);
    expect(claude.signals[0]!.aborted).toBe(true);
    expect(events).toContainEqual({ type: "fix_updated", proposalId: proposal.id, tripupKey: tripup!.key, status: "failed" });
  });

  it("reports which projects wait for their detect prompt to be acknowledged", async () => {
    const { core, client } = await coreWithTripup();
    try {
      expect(await client.detectStatus()).toEqual({ provider: null, local: false, waiting: [] });
      await client.updateSettings({ detect: { provider: "claude", model: null } });
      const projects = (await client.scopes()).filter((s) => s.scope.kind === "project").map((s) => s.key);
      expect(projects.length).toBeGreaterThan(0);
      expect(await client.detectStatus()).toEqual({ provider: "claude", local: false, waiting: projects });
      const preview = await client.detectPrompt(projects[0]!);
      await client.acknowledge("detect", projects[0]!, { provider: preview.provider, shape: preview.shape });
      expect((await client.detectStatus()).waiting).toEqual(projects.slice(1));
    } finally {
      await core.close();
    }
  });

  it("marks manual-only skills from their front matter, never fixes them, and has nothing to fix when all are", async () => {
    const { core, client, home } = await coreWithTripup();
    try {
      await client.updateSettings({ fix: { provider: "claude", model: "sonnet" } });
      const manualMd = join(home, ".agents", "skills", "release", "SKILL.md");
      write(manualMd, "---\nname: release\ndisable-model-invocation: true  # user only\n---\n# Release\n");
      await client.scan();
      const manualDoc = core.db.prepare("SELECT id, skill_dir, user_only FROM documents WHERE path = ?").get(manualMd) as { id: number; skill_dir: string; user_only: number };
      const demo = core.db.prepare("SELECT id, skill_dir, user_only FROM documents WHERE path LIKE '%/demo/SKILL.md'").get() as { id: number; skill_dir: string; user_only: number };
      expect([manualDoc.user_only, demo.user_only]).toEqual([1, 0]);

      const insert = (key: string, skills: Array<{ member: string; name: string; documentId: number; userOnly: boolean }>) =>
        core.db
          .prepare(
            `INSERT INTO findings (session_id, detector, detector_version, tripup_key, scope_project_id, subject, title, document_id, applicable, event_ids, first_ts, last_ts, data)
             VALUES (NULL, 'unused_skill', 3, ?, NULL, 'unused-skills', 'x', NULL, ?, '[]', '2026-11-20', '2026-12-20', ?)`,
          )
          .run(key, skills.some((s) => !s.userOnly) ? 1 : 0, JSON.stringify({ members: skills.map((s) => s.member), skills, sessions: 25 }));
      const loadable = { member: demo.skill_dir, name: "demo", documentId: demo.id, userOnly: false };
      const manual = { member: manualDoc.skill_dir, name: "release", documentId: manualDoc.id, userOnly: true };
      insert("mixed", [loadable, manual]);
      const mixed = await client.tripup("mixed");
      expect(mixed).toMatchObject({ applicable: true, fixPerMember: true, members: [demo.skill_dir, manualDoc.skill_dir], manualOnlyMembers: [manualDoc.skill_dir] });
      expect(mixed.explanation).toContain("Agents can load these, but didn't (1)");
      expect(mixed.explanation).toContain("Manual-only (1): you have to invoke these yourself (`disable-model-invocation: true`), so agents never load them.");
      // A manual-only member: refused with why, before any provider.
      for (const call of [client.fixPrompt("mixed", undefined, manualDoc.skill_dir), client.generateFix("mixed", undefined, manualDoc.skill_dir)]) {
        const error = await rejection(call);
        expect(error.code).toBe("bad_request");
        expect(error.message).toMatch(/is manual-only, so there is no fix for it\. Manual-only: you have to invoke these yourself/);
      }
      expect((await client.fixPrompt("mixed", undefined, demo.skill_dir)).prompt).toContain("Skill demo unused");

      insert("manual", [manual]);
      const allManual = await client.tripup("manual");
      expect(allManual).toMatchObject({ applicable: false, noFixReason: "manual_only", fixPerMember: false, manualOnlyMembers: [manualDoc.skill_dir] });
      // A plugin roll-up has no fix for a different reason: its skills are read-only.
      core.db
        .prepare(
          `INSERT INTO findings (session_id, detector, detector_version, tripup_key, scope_project_id, subject, title, document_id, applicable, event_ids, first_ts, last_ts, data)
           VALUES (NULL, 'unused_skill', 3, 'plugin', NULL, 'plugin:claude plugin notion', 'x', NULL, 0, '[]', '2026-11-20', '2026-12-20', '{"members":["notion-search"]}')`,
        )
        .run();
      const reasons = Object.fromEntries((await client.tripups()).map((t) => [t.key, t.noFixReason]));
      expect(reasons).toMatchObject({ mixed: null, manual: "manual_only", plugin: "read_only" });
      expect(allManual.explanation).not.toContain("Agents can load these");
      const error = await rejection(client.generateFix("manual"));
      expect(error).toMatchObject({ code: "bad_request", message: expect.stringMatching(/every skill in trip-up manual is manual-only, so there is nothing to fix/) });
    } finally {
      await core.close();
    }
  });

  it("fixes one member of an unused-skill roll-up at a time", async () => {
    const { core, client, skill, replies } = await coreWithTripup();
    try {
      await client.updateSettings({ fix: { provider: "claude", model: "sonnet" } });
      const doc = core.db.prepare("SELECT id, skill_dir FROM documents WHERE path = ?").get(skill) as { id: number; skill_dir: string };
      const skills = [
        { member: doc.skill_dir, name: "demo", documentId: doc.id, userOnly: false },
        { member: "/elsewhere/skills/other", name: "other", documentId: doc.id, userOnly: false },
      ];
      core.db
        .prepare(
          `INSERT INTO findings (session_id, detector, detector_version, tripup_key, scope_project_id, subject, title, document_id, applicable, event_ids, first_ts, last_ts, data)
           VALUES (NULL, 'unused_skill', 2, 'rollup', NULL, 'unused-skills', '2 skills unused', NULL, 1, '[]', '2026-11-20', '2026-12-20', ?)`,
        )
        .run(JSON.stringify({ members: skills.map((s) => s.member), skills, sessions: 25 }));
      const detail = await client.tripup("rollup");
      expect(detail).toMatchObject({ fixPerMember: true, applicable: true, members: [doc.skill_dir, "/elsewhere/skills/other"] });
      expect((await rejection(client.fixPrompt("rollup"))).code).toBe("bad_request");
      expect((await rejection(client.fixPrompt("rollup", undefined, "/not/a/member"))).code).toBe("bad_request");

      const preview = await client.fixPrompt("rollup", undefined, doc.skill_dir);
      expect(preview.prompt).toContain("Trip-up: Skill demo unused in 25 sessions over 30 days");
      expect(preview.prompt).toContain(`<document path="${skill}">`);
      await client.acknowledge("fix", "global", preview);
      replies.push(JSON.stringify({ kind: "skill_description", summary: "s", rationale: "r", changes: [{ path: skill, edits: [{ oldText: "# Demo\n", newText: "# Demo skill\n" }], newContent: null }] }));
      const ready = await settled(client, (await client.generateFix("rollup", undefined, doc.skill_dir)).id);
      expect(ready).toMatchObject({ status: "ready", member: doc.skill_dir });
      expect(core.db.prepare("SELECT document_id, title FROM fix_proposals WHERE id = ?").get(ready.id)).toEqual({ document_id: doc.id, title: "Skill demo unused in 25 sessions over 30 days" });
    } finally {
      await core.close();
    }
  });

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

describe("a file trip-up through the API", () => {
  it("fixes the blamed file before the catalog knows it, then catalogs it and keeps counting later versions that hold the fix", async () => {
    const home = tempDir();
    const repo = join(home, "repo");
    const doc = join(repo, "docs", "setup.md");
    write(doc, "# Setup\n\nRun npm install to set up.\n");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "add", "docs/setup.md"]);
    readThenCorrected(home, "5e55a0b1-0000-4000-8000-000000000401", "2026-12-01", ["docs/setup.md"], "no, we use pnpm install here, the doc is outdated");
    const blame = JSON.stringify({
      corrections: [{ messageId: "m1", rule: "Use pnpm install.", appliesTo: { tool: "shell", pattern: "npm install" }, source: { fileId: "f1", quote: "Run npm install to set up.", why: "It says npm." } }],
    });
    // Classification runs in the core's ingest worker with real providers: classify here with a fake, on the same data dir.
    const { sweeper, dataDir } = newSweeper(home, { providers: fakeProviders({ ollama: fakeProvider("ollama", [blame]) }) });
    await sweeper.sweep();
    const fixReplies: string[] = [];
    const claude = fakeProvider("claude", fixReplies);
    const core = await startCore({ home, dataDir }, { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders({ claude }) });
    const client = createApiClient({ baseUrl: core.url, token: core.info.token });
    try {
      await client.scan();
      const tripup = (await client.tripups()).find((t) => t.detector === "misled_by_file")!;
      expect(tripup).toMatchObject({ subject: "docs/setup.md", fileKind: "docs", applicable: true, document: null });
      const realDoc = realpathSync(doc);

      await client.updateSettings({ fix: { provider: "claude", model: "sonnet" } });
      const preview = await client.fixPrompt(tripup.key);
      expect(preview.prompt).toContain("Run npm install to set up.");
      expect(preview.prompt).toContain("What in the file misled the agent: It says npm.");
      await client.acknowledge("fix", tripup.scope.kind === "project" ? `project:${tripup.scope.projectId}` : "global");
      fixReplies.push(
        JSON.stringify({ kind: "file_edit", summary: "Say pnpm", rationale: "The doc said npm.", changes: [{ path: realDoc, edits: [{ oldText: "Run npm install", newText: "Run pnpm install" }], newContent: null }] }),
      );
      const ready = await settled(client, (await client.generateFix(tripup.key)).id);
      expect(ready).toMatchObject({ status: "ready", kind: "file_edit", applicable: true });
      await client.applyFix(ready.id);
      expect(readFileSync(doc, "utf8")).toBe("# Setup\n\nRun pnpm install to set up.\n");

      // The next sweep catalogs the file; a later edit that keeps the fix is still a version with the fix, one that undoes it is not.
      await client.scan();
      writeFileSync(doc, "# Setup\n\nRun pnpm install to set up.\nThen run the tests.\n");
      await client.scan();
      writeFileSync(doc, "# Setup\n\nRun npm install to set up.\n");
      await client.scan();
      const db = openDatabase(join(dataDir, DB_FILE_NAME), { readOnly: true });
      try {
        expect(db.prepare("SELECT kind FROM documents WHERE path = ?").get(realDoc)).toEqual({ kind: "repo_file" });
        expect((db.prepare("SELECT count(*) AS n FROM fix_versions WHERE path = ?").get(realDoc) as { n: number }).n).toBe(2);
      } finally {
        db.close();
      }
      expect(await client.followup(ready.id)).toMatchObject({ verdict: null, recurrences: 0 });
    } finally {
      await core.close();
    }
  });
});

describe("commandExcerpt", () => {
  it("shows the line of a script that names the path, else its last line, marking what it leaves out", () => {
    const script = ["cd /repo", "ls skills", "sed -n '1,40p' /s/demo/references/limits.md", "echo done"].join("\n");
    expect(commandExcerpt(script, "/s/demo/references/limits.md")).toBe("… sed -n '1,40p' /s/demo/references/limits.md …");
    expect(commandExcerpt("cd /repo\ncat references/limits.md", "/s/demo/references/limits.md")).toBe("… cat references/limits.md");
    expect(commandExcerpt(script, "/elsewhere/x.md")).toBe("… echo done");
    expect(commandExcerpt("cat a.md", "/r/a.md")).toBe("cat a.md");
    const long = `node -e "${"x".repeat(600)}" /s/demo/SKILL.md`;
    const excerpt = commandExcerpt(long, "/s/demo/SKILL.md");
    expect(excerpt).toContain("/s/demo/SKILL.md");
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(402);
  });
});
