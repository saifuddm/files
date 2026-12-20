import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
