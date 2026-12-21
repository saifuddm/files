import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acknowledge } from "../src/acks.ts";
import { openDatabase } from "../src/db/open.ts";
import { detectPromptSample } from "../src/detect/run.ts";
import { getTripup, listTripups } from "../src/tripups/query.ts";
import { fileUsage } from "../src/tripups/files.ts";
import { DB_FILE_NAME } from "../src/paths.ts";
import { SettingsStore } from "../src/settings.ts";
import { fakeProvider, fakeProviders, gitRepo, newSweeper, readThenCorrected, tempDir, write } from "./helpers.ts";

/** A Claude transcript in `repo` where the agent runs npm and the user corrects it. */
function correctedSession(home: string, id: string, day: string, correction: string) {
  const cwd = join(home, "repo");
  const base = { cwd, sessionId: id, isSidechain: false };
  const lines = [
    { ...base, type: "user", uuid: `${id}-u1`, parentUuid: null, timestamp: `${day}T10:00:00.000Z`, userType: "external", promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content: "set up the project" } },
    {
      ...base,
      type: "assistant",
      uuid: `${id}-a1`,
      parentUuid: `${id}-u1`,
      timestamp: `${day}T10:00:05.000Z`,
      message: { id: `${id}-m1`, type: "message", role: "assistant", content: [{ type: "tool_use", id: `${id}-t1`, name: "Bash", input: { command: "npm install" } }] },
    },
    { ...base, type: "user", uuid: `${id}-r1`, parentUuid: `${id}-a1`, timestamp: `${day}T10:00:06.000Z`, message: { role: "user", content: [{ tool_use_id: `${id}-t1`, type: "tool_result", content: "ok" }] } },
    { ...base, type: "user", uuid: `${id}-u2`, parentUuid: `${id}-r1`, timestamp: `${day}T10:00:10.000Z`, userType: "external", promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content: correction } },
  ];
  write(join(home, ".claude", "projects", "-repo", `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
}

const reply = (rule: string) =>
  JSON.stringify({ corrections: [{ messageId: "m1", rule, appliesTo: { tool: "shell", pattern: "npm install" }, source: { fileId: null, quote: null, why: null } }] });

describe("repeated_correction classification", () => {
  it("sends nothing to a cloud provider until the project's prompt is acknowledged, then clusters across sessions", async () => {
    const home = tempDir();
    gitRepo(join(home, "repo"));
    correctedSession(home, "5e55a0b1-0000-4000-8000-000000000001", "2026-12-01", "no, we use pnpm here, not npm");
    correctedSession(home, "5e55a0b1-0000-4000-8000-000000000002", "2026-12-02", "stop using npm, this repo uses pnpm");
    const claude = fakeProvider("claude", [reply("Use pnpm, not npm."), reply("Always use pnpm instead of npm.")]);
    const { sweeper, dataDir, all } = newSweeper(home, { providers: fakeProviders({ claude }) });
    const db = openDatabase(join(dataDir, DB_FILE_NAME));
    try {
      const settings = new SettingsStore(db, fakeProviders({ claude }));
      await settings.set({ detect: { provider: "claude", model: "haiku" } });

      const first = await sweeper.sweep();
      expect(first.stats).toMatchObject({ sessionsClassified: 0, classificationsFailed: 0 });
      expect(claude.prompts).toEqual([]);

      const projectId = all<{ project_id: number }>("SELECT DISTINCT project_id FROM sessions")[0]!.project_id;
      acknowledge(db, "detect", `project:${projectId}`, "claude", new Date().toISOString());
      const second = await sweeper.sweep();
      expect(second.stats).toMatchObject({ sessionsClassified: 2, classificationsFailed: 0 });
      // Only the correction is sent, with the action before it; the opening request is not.
      expect(claude.prompts[0]).toContain("ran: npm install");
      expect(claude.prompts.join("\n")).not.toContain("set up the project");

      // Newest sessions are classified first, so the first reply is the 12-02 session's; the oldest rule names the cluster.
      const findings = all<{ subject: string; scope_project_id: number }>("SELECT subject, scope_project_id FROM findings WHERE detector = 'repeated_correction'");
      expect(findings).toEqual([
        { subject: "Always use pnpm instead of npm.", scope_project_id: projectId },
        { subject: "Always use pnpm instead of npm.", scope_project_id: projectId },
      ]);

      // Classified sessions are not sent again.
      await sweeper.sweep();
      expect(claude.prompts).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("records a failed classification with its raw output and retries it later", async () => {
    const home = tempDir();
    gitRepo(join(home, "repo"));
    correctedSession(home, "5e55a0b1-0000-4000-8000-000000000003", "2026-12-01", "no, don't use npm");
    const ollama = fakeProvider("ollama", ["not json", "still not json"]);
    const { sweeper, all } = newSweeper(home, { providers: fakeProviders({ ollama }) });
    // Ollama running and local: it is the default detect provider and needs no acknowledgement.
    const { stats } = await sweeper.sweep();
    expect(stats).toMatchObject({ sessionsClassified: 0, classificationsFailed: 1 });
    expect(all("SELECT error, raw_output FROM session_detections WHERE detector = 'repeated_correction'")).toEqual([
      { error: expect.stringMatching(/not JSON/), raw_output: "raw:still not json" },
    ]);
    // Within the retry interval the session is not sent again.
    await sweeper.sweep();
    expect(ollama.prompts).toHaveLength(2);
  });
});

describe("misled_by_file attribution", () => {
  it("blames the file the agent read, with a quote from it, never shows a secret, and makes the trip-up fixable", async () => {
    const home = tempDir();
    const repo = join(home, "repo");
    write(join(repo, "docs", "setup.md"), "# Setup\n\nRun npm install to set up.\nThen start the server.\n");
    write(join(repo, ".env"), "API_TOKEN=hunter2\n");
    write(join(repo, "notes.md"), "scratch\n");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "add", "docs/setup.md", ".env"]); // .env tracked by mistake; notes.md untracked
    readThenCorrected(home, "5e55a0b1-0000-4000-8000-000000000301", "2026-12-01", ["docs/setup.md", ".env", "notes.md"], "no, we use pnpm install here, the setup doc is outdated");
    readThenCorrected(home, "5e55a0b1-0000-4000-8000-000000000302", "2026-12-02", ["docs/setup.md"], "wrong, pnpm install, not npm install");
    const blame = (quote: string) =>
      JSON.stringify({
        corrections: [{ messageId: "m1", rule: "Use pnpm install, not npm install.", appliesTo: { tool: "shell", pattern: "npm install" }, source: { fileId: "f1", quote, why: "The setup doc says npm." } }],
      });
    // Newest first: the 12-02 session gets the real quote; the 12-01 quote is not in the file, so its correction counts and its blame does not.
    const ollama = fakeProvider("ollama", [blame("Run npm install to set up."), blame("npm install everything")]);
    const { sweeper, dataDir, all } = newSweeper(home, { providers: fakeProviders({ ollama }) });
    await sweeper.sweep();

    expect(ollama.prompts).toHaveLength(2);
    const prompts = ollama.prompts.join("\n");
    expect(prompts).toContain("- f1: docs/setup.md (whole file)");
    expect(prompts).toContain("3| Run npm install to set up.");
    expect(prompts).not.toContain(".env");
    expect(prompts).not.toContain("hunter2");
    expect(prompts).not.toContain("notes.md");

    const db = openDatabase(join(dataDir, DB_FILE_NAME), { readOnly: true });
    try {
      const projectId = all<{ project_id: number }>("SELECT DISTINCT project_id FROM sessions")[0]!.project_id;
      const tripups = listTripups(db, { kind: "project", projectId });
      const misled = tripups.find((t) => t.detector === "misled_by_file")!;
      expect(misled).toMatchObject({ subject: "docs/setup.md", sessions: 1, fileKind: "docs", applicable: true, noFixReason: null, document: null });
      // Every correction still counts toward its rule's cluster.
      expect(tripups.find((t) => t.detector === "repeated_correction")).toMatchObject({ sessions: 2 });
      expect(getTripup(db, misled.key)!.blames).toMatchObject([
        { file: "docs/setup.md", quote: "Run npm install to set up.", why: "The setup doc says npm.", message: "wrong, pnpm install, not npm install", linesRead: null },
      ]);
      // Files counts every file read, blamed or not (locally).
      expect(fileUsage(db, projectId).files.map((f) => [f.relPath, f.reads, f.blamed, f.tripupKey !== null])).toEqual([
        ["docs/setup.md", 2, 1, true],
        [".env", 1, 0, false],
        ["notes.md", 1, 0, false],
      ]);
    } finally {
      db.close();
    }
  });
});

describe("classification on close and in the preview", () => {
  it("cancels a running classification when the sweep's signal aborts, without recording a failure", async () => {
    const home = tempDir();
    gitRepo(join(home, "repo"));
    correctedSession(home, "5e55a0b1-0000-4000-8000-000000000004", "2026-12-01", "no, don't use npm");
    const ollama = fakeProvider("ollama", [], { hang: true });
    const { sweeper, all } = newSweeper(home, { providers: fakeProviders({ ollama }) });
    const controller = new AbortController();
    const sweep = sweeper.sweep(undefined, controller.signal);
    while (ollama.prompts.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const { stats } = await sweep;
    expect(stats).toMatchObject({ sessionsClassified: 0, classificationsFailed: 0 });
    expect(ollama.signals).toHaveLength(1);
    expect(all("SELECT error FROM session_detections WHERE detector = 'repeated_correction'")).toEqual([]);
  }, 5000);

  it("previews the session the classifier sends next, however many newer sessions have nothing to send", async () => {
    const home = tempDir();
    gitRepo(join(home, "repo"));
    correctedSession(home, "5e55a0b1-0000-4000-8000-000000000100", "2026-11-01", "no, we use pnpm here");
    for (let i = 0; i < 55; i++) correctedSession(home, `5e55a0b1-0000-4000-8000-0000000002${String(i).padStart(2, "0")}`, "2026-12-01", "thanks, looks good");
    const { sweeper, dataDir, all } = newSweeper(home, { classifyPerPass: 0 });
    await sweeper.sweep();
    const db = openDatabase(join(dataDir, DB_FILE_NAME), { readOnly: true });
    try {
      const projectId = all<{ project_id: number }>("SELECT DISTINCT project_id FROM sessions")[0]!.project_id;
      expect(detectPromptSample(db, projectId)).toContain("no, we use pnpm here");
    } finally {
      db.close();
    }
  });
});

describe("settings", () => {
  it("persist in SQLite over defaults, merging sources", async () => {
    const path = join(tempDir(), DB_FILE_NAME);
    const claude = fakeProvider("claude");
    const db = openDatabase(path);
    const settings = new SettingsStore(db, fakeProviders({ claude }));
    expect(await settings.get()).toEqual({
      detect: { provider: null, model: null },
      fix: { provider: "claude", model: null },
      effort: "medium",
      followupWindowDays: 30,
      sources: { claude: true, codex: true, antigravity: true },
    });
    await settings.set({ effort: "high", sources: { codex: false } });
    await settings.set({ sources: { antigravity: false } });
    db.close();

    const reopened = new SettingsStore(openDatabase(path), fakeProviders({ claude }));
    expect(await reopened.get()).toMatchObject({ effort: "high", sources: { claude: true, codex: false, antigravity: false } });
    expect(await reopened.resolve("fix")).toMatchObject({ model: "fake-model", provider: { id: "claude" } });
    expect(await reopened.resolve("detect")).toBeNull();
  });
});
