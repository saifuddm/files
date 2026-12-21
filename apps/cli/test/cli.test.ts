import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApiClient, envelope, SweepStats, Tripup, TripupDetail, FixProposal } from "@tripup/contracts";
import { connectToCore, startCore } from "@tripup/core";
import { z } from "zod";
import { run } from "../src/cli.ts";
import type { Context } from "../src/context.ts";
import { fakeProvider, fakeProviders, fixture, gitRepo, tempDir, write } from "../../../packages/core/test/helpers.ts";
import { DatabaseSync } from "node:sqlite";

const SKILL_TEXT = Array.from({ length: 12 }, (_, i) => (i === 0 ? "# Demo" : `line ${i + 1}`)).join("\n") + "\n";

/** A home whose Claude transcript reads ~/.agents/skills/demo/SKILL.md past its end: one read_past_end trip-up. */
function fixtureHome() {
  const home = tempDir();
  gitRepo(join(home, "repo"));
  const skill = join(home, ".agents", "skills", "demo", "SKILL.md");
  write(skill, SKILL_TEXT);
  write(join(home, ".claude", "projects", "-repo", "5e55a0b1-1111-4111-8111-111111111111.jsonl"), fixture("claude/main.jsonl", home));
  return { home, skill, dataDir: tempDir() };
}

function testContext() {
  const { home, skill, dataDir } = fixtureHome();
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const replies: Array<string | Error> = [];
  const claude = fakeProvider("claude", replies);
  const providers = fakeProviders({ claude });
  const ctx: Context = {
    dataDir,
    home,
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
      interactive: false,
      confirm: async (question) => {
        questions.push(question);
        return false;
      },
    },
    coreOptions: { providers, classify: false },
  };
  const cli = async (...argv: string[]) => {
    out.length = 0;
    err.length = 0;
    const code = await run(argv, ctx);
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  };
  const json = async (...argv: string[]) => {
    const result = await cli(...argv, "--json");
    return { ...result, body: JSON.parse(result.stdout) as { schemaVersion: number; ok: boolean; data?: unknown; error?: { code: string; message: string } } };
  };
  /** A core that keeps running across commands, as the app or `tripup serve` would be. */
  const startRunningCore = () => startCore({ home, dataDir }, { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers });
  return { ctx, cli, json, home, skill, dataDir, claude, replies, questions, startRunningCore };
}

const fixReply = (skill: string) =>
  JSON.stringify({
    kind: "doc_edit",
    summary: "Say how long the skill is",
    rationale: "Agents read past the end.",
    changes: [{ path: skill, edits: [{ oldText: "# Demo\n", newText: "# Demo\n\nThis file has 12 lines.\n" }], newContent: null }],
  });

describe("argument parsing and exit codes", () => {
  it("answers usage errors with exit 2, in the envelope under --json", async () => {
    const { cli, json } = testContext();
    expect((await cli("--help")).code).toBe(0);
    expect((await cli("--help")).stdout).toContain("fix generate <tripup>");
    expect((await cli("tripups", "--help")).stdout).toContain("Usage: tripup tripups [--scope");
    expect((await cli()).code).toBe(2);

    for (const argv of [["nope"], ["fix"], ["tripup", "show"], ["tripups", "--bogus"], ["tripups", "extra"], ["models", "gpt"], ["fix", "show", "abc"], ["ack", "both", "global"]]) {
      const result = await json(...argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.body).toMatchObject({ schemaVersion: 1, ok: false, error: { code: "bad_request" } });
    }
    const human = await cli("fix", "show", "abc");
    expect(human.stdout).toBe("");
    expect(human.stderr).toMatch(/^tripup: fix id must be a positive integer/);
    expect((await json("--version")).body).toMatchObject({ ok: true, data: { version: expect.any(String) } });
  });

  it("exits 3 when fix generate without --wait finds no running core", async () => {
    const { json, dataDir } = testContext();
    const result = await json("fix", "generate", "abcd1234");
    expect(result.code).toBe(3);
    expect(result.body.error).toMatchObject({ code: "core_unavailable" });
    expect(connectToCore(dataDir)).toBeNull();
  });
});

describe("commands without a running core", () => {
  it("scans with an in-process core, then reads trip-ups, scopes, and usage from short-lived cores", async () => {
    const { cli, json, skill, dataDir } = testContext();
    const scan = await json("scan");
    expect(scan.code).toBe(0);
    expect(envelope(SweepStats).parse(scan.body)).toMatchObject({ ok: true, data: { filesIngested: 1 } });

    const human = await cli("scan");
    expect(human.stderr).toMatch(/No Tripup core was running: started one in this process for the scan/);
    expect(human.stdout).toMatch(/^Scanned: /);
    expect(connectToCore(dataDir)).toBeNull(); // the in-process core is gone

    const tripups = envelope(z.array(Tripup)).parse((await json("tripups", "--scope", "global")).body);
    expect(tripups.ok && tripups.data).toEqual([expect.objectContaining({ detector: "read_past_end", subject: skill, applicable: true })]);
    const key = tripups.ok ? tripups.data[0]!.key : "";
    expect((await json("tripups", "--scope", "project:999")).body).toMatchObject({ ok: true, data: [] });
    expect((await json("tripups", "--scope", "no-such-project")).code).toBe(2);

    const list = await cli("tripups");
    expect(list.stderr).toMatch(/No Tripup core is running: read from a core started in this process/);
    expect(list.stdout).toMatch(/^KEY\s+DETECTOR\s+SCOPE/);
    expect(list.stdout).toContain(key.slice(0, 8));

    // A key prefix resolves; the detail carries the evidence.
    const detail = envelope(TripupDetail).parse((await json("tripup", "show", key.slice(0, 6))).body);
    expect(detail.ok && detail.data.evidence[0]).toMatchObject({ agent: "claude", path: skill });
    expect((await cli("tripup", "show", key)).stdout).toContain(`Fix: tripup fix generate ${key.slice(0, 8)} --wait`);
    expect((await json("tripup", "show", "ffffffff")).code).toBe(1);

    expect((await json("scopes")).body).toMatchObject({ ok: true, data: expect.arrayContaining([expect.objectContaining({ key: "global" })]) });
    const usage = await json("usage", "--scope", "global");
    expect(usage.body).toMatchObject({ ok: true, data: [expect.objectContaining({ document: expect.objectContaining({ path: skill }) })] });
    // Global documents print as ~/… (relative to the home Tripup reads), like the app's list.
    expect((await cli("usage", "--scope", "global")).stdout).toMatch(/ ~\/\.agents\/skills\/demo\/SKILL\.md$/m);
    expect((await json("settings", "get", "effort")).body).toMatchObject({ ok: true, data: { key: "effort" } });

    // `settings` alone shows them; a role with no provider says what that means.
    const settings = await cli("settings");
    expect(settings.code).toBe(0);
    expect(settings.stdout).toContain("detect.provider = none (repeated corrections off: no local model)");
    // The last scan survives the core that ran it; its event count is the stored count status shows.
    const status = await json("status");
    const data = status.body.data as { sweep: { last: { eventsStored: number } | null }; counts: { events: number } };
    expect(data.sweep.last?.eventsStored).toBe(data.counts.events);
    expect((await cli("status")).stdout).toMatch(new RegExp(`Scan: last .*, ${data.counts.events} events stored`));
    const shown = await cli("tripup", "show", key);
    expect(shown.stdout).toMatch(/^1 session, 1 finding · /m);
  });
});

describe("command-scoped cores", () => {
  it("never publish core.json; another command waits for one to finish instead of using it", async () => {
    const { ctx, json, home, dataDir } = testContext();
    // Another command's in-process core, mid-command.
    const other = await startCore({ home, dataDir }, { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders(), publish: false });
    expect(connectToCore(dataDir)).toBeNull();
    // Work that outlives this command never lands on it.
    expect((await json("fix", "generate", "abcd1234")).code).toBe(3);
    const waiting = json("status");
    await new Promise((resolve) => setTimeout(resolve, 300));
    await other.close();
    const status = await waiting;
    expect(status.code).toBe(0);
    expect(status.body).toMatchObject({ ok: true, data: { pid: process.pid } });
    // Gives up with a clear message when the other command takes too long.
    const held = await startCore({ home, dataDir }, { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders(), publish: false });
    try {
      ctx.lockWaitMs = 300;
      const refused = await json("status");
      expect(refused.code).toBe(1);
      expect(refused.body.error).toMatchObject({ code: "conflict", message: expect.stringMatching(/another tripup command is using/) });
    } finally {
      await held.close();
    }
  });
});

describe("fixes from the CLI", () => {
  it("needs an acknowledgement, generates with --wait, and applies and reverts only after a person confirms at a terminal", async () => {
    const t = testContext();
    await t.json("scan");
    const core = await t.startRunningCore();
    try {
      await createApiClient({ baseUrl: core.url, token: core.info.token }).updateSettings({ fix: { provider: "claude", model: "sonnet" } });
      const key = ((await t.json("tripups")).body.data as Tripup[])[0]!.key;

      const refused = await t.json("fix", "generate", key);
      expect(refused.code).toBe(1);
      expect(refused.body.error).toMatchObject({ code: "ack_required", message: expect.stringContaining("tripup ack fix global") });
      expect(t.claude.prompts).toEqual([]);

      // ack refuses without a TTY; with one, it shows the prompt first, then records the acknowledgement.
      expect((await t.json("ack", "fix", "global")).code).toBe(1);
      t.ctx.io.interactive = true;
      const answers = [true, false, true, true];
      t.ctx.io.confirm = async (question) => {
        t.questions.push(question);
        return answers.shift() ?? false;
      };
      const ack = await t.cli("ack", "fix", "global");
      expect(ack.code).toBe(0);
      expect(ack.stdout).toContain(t.skill); // the prompt preview, printed before the question
      expect(t.questions[0]).toMatch(/^Send fix prompts like this for global to claude\?/);

      t.replies.push(fixReply(t.skill));
      t.ctx.io.interactive = false;
      const generated = await t.json("fix", "generate", key.slice(0, 8), "--wait");
      expect(generated.body.error).toBeUndefined();
      expect(generated.code).toBe(0);
      const fix = FixProposal.parse(generated.body.data);
      expect(fix).toMatchObject({ status: "ready", kind: "doc_edit", applicable: true });

      // No TTY, or --json: refused before anything is written.
      expect((await t.json("fix", "apply", String(fix.id))).code).toBe(1);
      t.ctx.io.interactive = true;
      expect((await t.json("fix", "apply", String(fix.id))).code).toBe(1);
      expect(readFileSync(t.skill, "utf8")).toBe(SKILL_TEXT);

      // A person declines, then confirms.
      const declined = await t.cli("fix", "apply", String(fix.id));
      expect(declined.code).toBe(1);
      expect(declined.stdout).toContain("+This file has 12 lines.");
      expect(readFileSync(t.skill, "utf8")).toBe(SKILL_TEXT);
      const applied = await t.cli("fix", "apply", String(fix.id));
      expect(applied.code).toBe(0);
      expect(readFileSync(t.skill, "utf8")).toContain("This file has 12 lines.");

      const reverted = await t.cli("fix", "revert", String(fix.id));
      expect(reverted.code).toBe(0);
      expect(readFileSync(t.skill, "utf8")).toBe(SKILL_TEXT);
      expect(t.questions.slice(1)).toEqual([`Apply fix #${fix.id} (1 file)?`, `Apply fix #${fix.id} (1 file)?`, `Revert fix #${fix.id} (1 file)?`]);

      // Commands used the running core: no in-process note.
      const status = await t.cli("status");
      expect(status.stderr).toBe("");
      expect(status.stdout).toContain(`pid ${process.pid}`);
    } finally {
      await core.close();
    }
  });

  it("refuses ack without a terminal before reaching the core, even when nothing is left to acknowledge", async () => {
    const t = testContext();
    await t.json("scan");
    // No core runs: none is started just to say "already acknowledged".
    const human = await t.cli("ack", "fix", "global");
    expect(human.code).toBe(1);
    expect(human.stderr).toMatch(/ack needs a person to confirm at an interactive terminal/);
    expect(human.stderr).not.toMatch(/No Tripup core is running/);
    const core = await t.startRunningCore();
    try {
      const api = createApiClient({ baseUrl: core.url, token: core.info.token });
      await api.updateSettings({ fix: { provider: "claude", model: "sonnet" } });
      const key = (await api.tripups())[0]!.key;
      await api.acknowledge("fix", "global", await api.fixPrompt(key));
      const json = await t.json("ack", "fix", "global");
      expect(json.code).toBe(1);
      expect(json.body.error).toMatchObject({ code: "conflict", message: expect.stringMatching(/interactive terminal/) });
    } finally {
      await core.close();
    }
  });

  it("acknowledges only the provider it showed, even if another preview for a new provider came in meanwhile", async () => {
    const t = testContext();
    await t.json("scan");
    const codex = fakeProvider("codex", []);
    const core = await startCore(
      { home: t.home, dataDir: t.dataDir },
      { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders({ claude: t.claude, codex }) },
    );
    try {
      const api = createApiClient({ baseUrl: core.url, token: core.info.token });
      await api.updateSettings({ fix: { provider: "claude", model: null } });
      const key = (await api.tripups())[0]!.key;
      t.ctx.io.interactive = true;
      // While the person reads the claude prompt, the app switches to codex and previews again.
      t.ctx.io.confirm = async () => {
        await api.updateSettings({ fix: { provider: "codex", model: null } });
        await api.fixPrompt(key);
        return true;
      };
      const ack = await t.cli("ack", "fix", "global");
      expect(ack.stdout).toContain("→ claude");
      expect(ack.code).toBe(1);
      expect(ack.stderr).toMatch(/changed since it was shown \(now codex\)/);
      await expect(api.generateFix(key)).rejects.toMatchObject({ code: "ack_required" });
      expect(codex.prompts).toEqual([]);
    } finally {
      await core.close();
    }
  });

  it("acks and generates one member of a roll-up of skills at a time (--member)", async () => {
    const t = testContext();
    await t.json("scan");
    // A roll-up of three unused skills, as the unused_skill detector writes it; the first is manual-only.
    const db = new DatabaseSync(join(t.dataDir, "tripup.db"));
    const doc = db.prepare("SELECT id, skill_dir FROM documents WHERE path = ?").get(t.skill) as { id: number; skill_dir: string };
    const manual = "/a/skills/release";
    const skills = [
      { member: manual, name: "release", documentId: doc.id, userOnly: true },
      { member: doc.skill_dir, name: "demo", documentId: doc.id, userOnly: false },
      { member: "/elsewhere/skills/other", name: "other", documentId: doc.id, userOnly: false },
    ];
    db.prepare(
      `INSERT INTO findings (session_id, detector, detector_version, tripup_key, scope_project_id, subject, title, document_id, applicable, event_ids, first_ts, last_ts, data)
       VALUES (NULL, 'unused_skill', 2, 'rollup', NULL, 'unused-skills', '2 skills unused', NULL, 1, '[]', '2026-11-20', '2026-12-20', ?)`,
    ).run(JSON.stringify({ members: skills.map((s) => s.member), skills, sessions: 25 }));
    db.close();
    const core = await t.startRunningCore();
    try {
      await createApiClient({ baseUrl: core.url, token: core.info.token }).updateSettings({ fix: { provider: "claude", model: "sonnet" } });
      t.ctx.io.interactive = true;
      t.ctx.io.confirm = async () => true;
      // The default sample is a member that can be fixed on its own, never the manual-only one.
      const ack = await t.cli("ack", "fix", "global", "--tripup", "rollup");
      expect(ack.code).toBe(0);
      expect(ack.stdout).toContain("Skill demo unused in 25 sessions");
      // --member is the member previewed.
      const wrong = await t.json("ack", "fix", "global", "--tripup", "rollup", "--member", "/not/a/member");
      expect(wrong.code).toBe(1); // refused first: --json never acknowledges
      const notMember = await t.cli("ack", "fix", "global", "--tripup", "rollup", "--member", "/not/a/member");
      expect(notMember.code).toBe(2);
      expect(notMember.stderr).toMatch(/is not a member of trip-up rollup/);

      // show prints the per-member command, and no empty "Where it happens".
      const shown = await t.cli("tripup", "show", "rollup");
      expect(shown.stdout).toContain(`Fix: tripup fix generate rollup --member ${doc.skill_dir} --wait (one skill at a time, only those agents can load; see below)`);
      // Members in two groups.
      expect(shown.stdout).toContain(["Agents can load these, but didn't (2):", `  ${doc.skill_dir}`, "  /elsewhere/skills/other"].join("\n"));
      expect(shown.stdout).toContain(
        [
          "Manual-only (1): you have to invoke these yourself (`disable-model-invocation: true`), so agents never load them. If you didn't use them either, consider removing them.",
          `  ${manual}`,
        ].join("\n"),
      );
      expect(shown.stdout).not.toContain("Members:");
      // The manual-only member is refused with why.
      const manualAck = await t.cli("ack", "fix", "global", "--tripup", "rollup", "--member", manual);
      expect(manualAck.code).toBe(2);
      expect(manualAck.stderr).toMatch(/is manual-only, so there is no fix for it/);
      expect(shown.stdout).not.toContain("Where it happens");
      expect(shown.stdout).toMatch(/^0 sessions, 1 finding · /m);

      t.ctx.io.interactive = false;
      expect((await t.json("fix", "generate", "rollup", "--wait")).body.error).toMatchObject({ code: "bad_request", message: expect.stringMatching(/fix one member at a time/) });
      t.replies.push(fixReply(t.skill));
      const generated = await t.json("fix", "generate", "rollup", "--member", doc.skill_dir, "--wait");
      expect(generated.body.error).toBeUndefined();
      expect(FixProposal.parse(generated.body.data)).toMatchObject({ status: "ready", member: doc.skill_dir });
      expect((await t.json("fix", "generate", "rollup", "--member", manual, "--wait")).body.error).toMatchObject({ code: "bad_request", message: expect.stringMatching(/manual-only/) });
    } finally {
      await core.close();
    }
  });

  it("says there is nothing to fix when every skill of a roll-up is manual-only", async () => {
    const t = testContext();
    await t.json("scan");
    const db = new DatabaseSync(join(t.dataDir, "tripup.db"));
    const doc = db.prepare("SELECT id FROM documents WHERE path = ?").get(t.skill) as { id: number };
    const skills = [{ member: "/a/skills/release", name: "release", documentId: doc.id, userOnly: true }];
    db.prepare(
      `INSERT INTO findings (session_id, detector, detector_version, tripup_key, scope_project_id, subject, title, document_id, applicable, event_ids, first_ts, last_ts, data)
       VALUES (NULL, 'unused_skill', 3, 'manual', NULL, 'unused-skills', 'Skill release unused in 25 sessions over 30 days (manual-only)', NULL, 0, '[]', '2026-11-20', '2026-12-20', ?)`,
    ).run(JSON.stringify({ members: skills.map((s) => s.member), skills, sessions: 25 }));
    db.prepare(
      `INSERT INTO findings (session_id, detector, detector_version, tripup_key, scope_project_id, subject, title, document_id, applicable, event_ids, first_ts, last_ts, data)
       VALUES (NULL, 'unused_skill', 3, 'plugin', NULL, 'plugin:claude plugin notion', 'claude plugin notion: 1 skill unused', NULL, 0, '[]', '2026-11-20', '2026-12-20', '{"members":["notion-search"],"sessions":25}')`,
    ).run();
    db.close();
    // The FIX column says why there is no fix: manual-only skills vs read-only plugin skills.
    const listed = (await t.cli("tripups", "--scope", "global")).stdout.split("\n");
    expect(listed.find((line) => line.startsWith("manual "))).toMatch(/ manual +Skill release unused/);
    expect(listed.find((line) => line.startsWith("plugin "))).toMatch(/ read-only +claude plugin notion/);
    const json = ((await t.json("tripups", "--scope", "global")).body as { data: Array<{ key: string; noFixReason: string | null }> }).data;
    expect(Object.fromEntries(json.map((x) => [x.key, x.noFixReason]))).toMatchObject({ manual: "manual_only", plugin: "read_only" });
    const shown = await t.cli("tripup", "show", "manual");
    expect(shown.stdout).toContain("Fix: none (every skill here is manual-only; agents never load them on their own)");
    expect(shown.stdout).not.toContain("Agents can load these");
    expect(shown.stdout).toMatch(/^Manual-only \(1\): you have to invoke .* consider removing them\.\n  \/a\/skills\/release$/m);
    t.ctx.io.interactive = true;
    t.ctx.io.confirm = async () => true;
    const ack = await t.cli("ack", "fix", "global", "--tripup", "manual");
    expect(ack.code).toBe(1);
    expect(ack.stderr).toMatch(/has nothing to fix: every skill in it is manual-only/);
  });
});
