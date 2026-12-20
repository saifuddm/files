import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApiClient } from "@tripup/contracts";
import { connectToCore, holdCore, startCore, type Connection } from "../src/index.ts";
import { acquireCoreLock } from "../src/lock.ts";
import { LOCK_PID_FILE_NAME } from "../src/paths.ts";
import { startIngest } from "../src/ingest/service.ts";
import { fakeProviders, fixture, gitRepo, tempDir, write } from "./helpers.ts";

describe("core lock", () => {
  it("refuses a second owner while the first holds it, in this process and in another", async () => {
    const dataDir = tempDir();
    const lock = acquireCoreLock(dataDir);
    expect(() => acquireCoreLock(dataDir)).toThrow(`another Tripup core is running (pid ${process.pid})`);
    lock.release();
    acquireCoreLock(dataDir).release();

    // Another process holds the lock; once it dies (SIGKILL, no cleanup) the kernel releases it.
    const child = spawn(process.execPath, ["-e", `import(${JSON.stringify(join(import.meta.dirname, "..", "src", "lock.ts"))}).then((m) => { globalThis.lock = m.acquireCoreLock(${JSON.stringify(dataDir)}); console.log("held"); setInterval(() => {}, 1000); })`]);
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    expect(() => acquireCoreLock(dataDir)).toThrow(`pid ${child.pid}`);
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    const after = acquireCoreLock(dataDir);
    expect(readFileSync(join(dataDir, LOCK_PID_FILE_NAME), "utf8")).toBe(String(process.pid));
    after.release();
  });
});

describe("startCore", () => {
  it("ingests in the worker thread and serves reads on the main connection", async () => {
    const home = tempDir();
    gitRepo(join(home, "repo"));
    write(join(home, ".claude", "projects", "-repo", "5e55a0b1-1111-4111-8111-111111111111.jsonl"), fixture("claude/main.jsonl", home));
    const dataDir = tempDir();
    const progress: number[] = [];
    const core = await startCore(
      { home, dataDir },
      { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders(), onEvent: (event) => event.type === "sweep_progress" && progress.push(event.done) },
    );
    try {
      await expect(startCore({ home, dataDir }, { classify: false, providers: fakeProviders() })).rejects.toThrow(/another Tripup core is running/);
      // Two requests while the first runs coalesce into one follow-up sweep.
      const [first, second, third] = await Promise.all([core.ingest.sweep(), core.ingest.sweep(), core.ingest.sweep()]);
      expect(first.filesIngested).toBe(1);
      expect(second).toBe(third);
      expect(second.filesIngested).toBe(0);
      expect(progress).toContain(1);
      expect(core.db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'user_message'").get()).toEqual({ n: 1 });
    } finally {
      await core.close();
    }
    // The lock is released on close.
    const again = await startCore({ home, dataDir }, { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders() });
    await again.close();
  });

  it("sweeps when the watcher sees a new transcript", async () => {
    const home = tempDir();
    const projects = join(home, ".claude", "projects", "-repo");
    write(join(projects, "placeholder.txt"), "");
    const sweeps: number[] = [];
    const core = await startCore(
      { home, dataDir: tempDir() },
      { intervalMs: 0, debounceMs: 50, initialSweep: false, classify: false, providers: fakeProviders(), onEvent: (event) => event.type === "sweep_done" && sweeps.push(event.stats.filesIngested) },
    );
    try {
      await core.ingest.sweep(); // registers the watchers
      // FSEvents needs a moment after a watcher starts before it reports changes.
      await new Promise((resolve) => setTimeout(resolve, 500));
      write(join(projects, "5e55a0b1-1111-4111-8111-111111111111.jsonl"), fixture("claude/main.jsonl", home));
      const deadline = Date.now() + 10_000;
      while (!sweeps.includes(1) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(sweeps).toContain(1);
    } finally {
      await core.close();
    }
  }, 15_000);

  it("fails pending and later sweeps when the worker dies, and still closes", async () => {
    // A data dir that is a file: the worker cannot open its database and exits at startup.
    const dataDir = join(tempDir(), "file");
    write(dataDir, "");
    const ingest = startIngest({ home: tempDir(), dataDir }, { watch: false, intervalMs: 0 });
    await expect(ingest.sweep()).rejects.toThrow();
    await expect(ingest.sweep()).rejects.toThrow();
    await ingest.close();
  });
});

describe("holdCore", () => {
  const quiet = { watch: false, intervalMs: 0, initialSweep: false, classify: false } as const;

  async function until<T>(get: () => T | undefined, ms = 5000): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = get();
      if (value !== undefined) return value;
      if (Date.now() > deadline) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("never publishes a command-scoped core, waits it out, then owns the core", async () => {
    const home = tempDir();
    const dataDir = tempDir();
    const temporary = await startCore({ home, dataDir }, { ...quiet, providers: fakeProviders(), publish: false });
    expect(connectToCore(dataDir)).toBeNull();
    const ready: Connection[] = [];
    const failed: string[] = [];
    const holder = holdCore({ home, dataDir }, { ...quiet, providers: fakeProviders() }, { onReady: (c) => ready.push(c), onFailed: (m) => failed.push(m) }, { pollMs: 20 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(ready).toEqual([]); // not attached to a core that is about to close
      await temporary.close();
      const own = await until(() => ready[0]);
      expect(own.attached).toBe(false);
      expect(connectToCore(dataDir)?.info.token).toBe(own.token);
      expect(failed).toEqual([]);
    } finally {
      await holder.close();
    }
    expect(connectToCore(dataDir)).toBeNull();
  });

  it("attaches to a published core and takes over when it stops", async () => {
    const home = tempDir();
    const dataDir = tempDir();
    const serve = await startCore({ home, dataDir }, { ...quiet, providers: fakeProviders() });
    const ready: Connection[] = [];
    let connecting = 0;
    const holder = holdCore(
      { home, dataDir },
      { ...quiet, providers: fakeProviders() },
      { onReady: (c) => ready.push(c), onConnecting: () => connecting++, onFailed: (m) => expect.fail(m) },
      { pollMs: 20 },
    );
    try {
      expect(await until(() => ready[0])).toEqual({ baseUrl: serve.url, token: serve.info.token, attached: true });
      await serve.close();
      const own = await until(() => ready[1]);
      expect(connecting).toBe(1);
      expect(own.attached).toBe(false);
      const response = await fetch(`${own.baseUrl}/v1/status`, { headers: { authorization: `Bearer ${own.token}` } });
      expect(response.status).toBe(200);
    } finally {
      await holder.close();
    }
  });
});

/** A Claude transcript: a user message, then each tool call with its result. */
function claudeTranscript(cwd: string, sid: string, calls: Array<{ id: string; name: string; input: Record<string, unknown>; result: string; isError?: boolean }>): string {
  const line = (fields: Record<string, unknown>) => JSON.stringify({ isSidechain: false, cwd, sessionId: sid, ...fields });
  const lines = [line({ type: "user", uuid: "u0", parentUuid: null, timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: "go" } })];
  calls.forEach((call, i) => {
    lines.push(
      line({
        type: "assistant",
        uuid: `a${i}`,
        parentUuid: `u${i}`,
        timestamp: `2026-12-01T10:00:0${i + 1}.000Z`,
        message: { id: `m${i}`, type: "message", role: "assistant", content: [{ type: "tool_use", id: call.id, name: call.name, input: call.input }] },
      }),
      line({
        type: "user",
        uuid: `u${i + 1}`,
        parentUuid: `a${i}`,
        timestamp: `2026-12-01T10:00:0${i + 1}.500Z`,
        message: { role: "user", content: [{ tool_use_id: call.id, type: "tool_result", content: call.result, is_error: call.isError ?? false }] },
      }),
    );
  });
  return `${lines.join("\n")}\n`;
}

describe("missing files under symlinked directories", () => {
  it("match the skill's real directory, and say which missing files the skill links to and which were guessed", async () => {
    const home = tempDir();
    gitRepo(join(home, "repo"));
    const demo = join(home, ".agents", "skills", "demo");
    write(join(demo, "SKILL.md"), "# Demo\nSee references/gone.md and `templates.md`\n");
    write(join(demo, "templates.md"), "# Templates\n");
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(demo, join(home, ".claude", "skills", "demo"));
    const gone = join(home, ".claude", "skills", "demo", "references", "gone.md");
    const sid = "5e55a0b1-3333-4333-8333-333333333333";
    write(
      join(home, ".claude", "projects", "-repo", `${sid}.jsonl`),
      claudeTranscript(join(home, "repo"), sid, [
        { id: "toolu_gone", name: "Read", input: { file_path: gone }, result: "<tool_use_error>File does not exist.</tool_use_error>", isError: true },
        { id: "toolu_guess", name: "Read", input: { file_path: join(demo, "lock-optimistic.md") }, result: "<tool_use_error>File does not exist.</tool_use_error>", isError: true },
        // SKILL.md links templates.md correctly (next to it); the agent guessed a references/ prefix.
        { id: "toolu_prefix", name: "Read", input: { file_path: join(demo, "references", "templates.md") }, result: "<tool_use_error>File does not exist.</tool_use_error>", isError: true },
      ]),
    );
    const core = await startCore({ home, dataDir: tempDir() }, { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders() });
    try {
      const client = createApiClient({ baseUrl: core.url, token: core.info.token });
      await client.scan();
      const tripups = (await client.tripups("global")).filter((t) => t.detector === "missing_file");
      expect(tripups).toEqual([expect.objectContaining({ subject: realpathSync(demo) })]);
      const detail = await client.tripup(tripups[0]!.key);
      expect(detail.members).toEqual([join(realpathSync(demo), "lock-optimistic.md"), join(realpathSync(demo), "references", "gone.md"), join(realpathSync(demo), "references", "templates.md")]);
      expect(detail.title).toBe("Agents read files in skill demo that do not exist");
      // SKILL.md names references/gone.md (a stale link); nothing names lock-optimistic.md or references/templates.md (guesses:
      // SKILL.md's templates.md is the existing file next to it, not a link to references/templates.md).
      expect(detail.explanation).toContain("The skill links to references/gone.md (one of its files names it), so the link is stale");
      expect(detail.explanation).toContain("Nothing in the skill names lock-optimistic.md, references/templates.md: the agent guessed those paths.");
    } finally {
      await core.close();
    }
  });
});

describe("sessions in deleted worktrees", () => {
  it("map their reads to project documents by the inferred worktree root, one touch per tool call", async () => {
    const home = tempDir();
    const repo = join(home, "repo");
    gitRepo(repo);
    write(join(repo, "AGENTS.md"), "# Rules\nline 2\nline 3\n");
    // The session ran in <repo>/.claude/worktrees/gone, which no longer exists.
    const cwd = join(repo, ".claude", "worktrees", "gone");
    const sid = "5e55a0b1-2222-4222-8222-222222222222";
    const line = (fields: Record<string, unknown>) => JSON.stringify({ isSidechain: false, cwd, sessionId: sid, ...fields });
    const transcript = [
      line({ type: "user", uuid: "u1", parentUuid: null, timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: "follow the rules" } }),
      line({
        type: "assistant",
        uuid: "a1",
        parentUuid: "u1",
        timestamp: "2026-12-01T10:00:01.000Z",
        message: { id: "m1", type: "message", role: "assistant", content: [{ type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: join(cwd, "AGENTS.md") } }] },
      }),
      line({
        type: "user",
        uuid: "u2",
        parentUuid: "a1",
        timestamp: "2026-12-01T10:00:01.500Z",
        message: { role: "user", content: [{ tool_use_id: "toolu_read", type: "tool_result", content: "# Rules" }] },
        toolUseResult: { type: "text", file: { filePath: join(cwd, "AGENTS.md"), content: "# Rules\nline 2\nline 3\n", numLines: 3, startLine: 1, totalLines: 3 } },
      }),
      line({
        type: "assistant",
        uuid: "a2",
        parentUuid: "u2",
        timestamp: "2026-12-01T10:00:02.000Z",
        message: { id: "m2", type: "message", role: "assistant", content: [{ type: "tool_use", id: "toolu_sed", name: "Bash", input: { command: "sed -n '1,2p' AGENTS.md" } }] },
      }),
      line({
        type: "user",
        uuid: "u3",
        parentUuid: "a2",
        timestamp: "2026-12-01T10:00:02.500Z",
        message: { role: "user", content: [{ tool_use_id: "toolu_sed", type: "tool_result", content: "# Rules\nline 2", is_error: false }] },
        toolUseResult: { stdout: "# Rules\nline 2", stderr: "", interrupted: false, isImage: false },
      }),
    ].join("\n");
    write(join(home, ".claude", "projects", "-repo--claude-worktrees-gone", `${sid}.jsonl`), `${transcript}\n`);
    const dataDir = tempDir();
    const core = await startCore({ home, dataDir }, { watch: false, intervalMs: 0, initialSweep: false, classify: false, providers: fakeProviders() });
    try {
      const client = createApiClient({ baseUrl: core.url, token: core.info.token });
      await client.scan();
      expect(core.db.prepare("SELECT project_via, root FROM sessions").get()).toEqual({ project_via: "ancestor", root: null });
      const project = (await client.scopes()).find((s) => s.scope.kind === "project")!;
      const usage = (await client.usage(project.key)).find((u) => u.document.relPath === "AGENTS.md")!;
      // The Read call and the Bash call (an exec event plus its parsed read) are one touch each.
      expect(usage).toMatchObject({ touches: 2, reads: 2, sessions: 1 });
      // The worktree's version is unknown, but the document never changed: mapped, as assumed.
      expect(usage.readMapping).toEqual({ mapped: 2, assumed: 2, changedSince: 0, rangeUnknown: 0 });
      expect(usage.sections.map((section) => section.reads)).toEqual([2]);
    } finally {
      await core.close();
    }
  });
});
