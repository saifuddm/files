import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openCore } from "../src/index.ts";
import { acquireCoreLock } from "../src/lock.ts";
import { LOCK_FILE_NAME } from "../src/paths.ts";
import { fixture, gitRepo, tempDir, write } from "./helpers.ts";

describe("core lock", () => {
  it("refuses a second owner while the first is alive and replaces a stale lock", () => {
    const dataDir = tempDir();
    const lock = acquireCoreLock(dataDir);
    expect(() => acquireCoreLock(dataDir)).toThrow(/another Tripup core is running/);
    lock.release();

    write(join(dataDir, LOCK_FILE_NAME), String(process.ppid));
    expect(() => acquireCoreLock(dataDir)).toThrow(`pid ${process.ppid}`);

    write(join(dataDir, LOCK_FILE_NAME), "999999999");
    const replaced = acquireCoreLock(dataDir);
    expect(readFileSync(join(dataDir, LOCK_FILE_NAME), "utf8")).toBe(String(process.pid));
    replaced.release();
  });
});

describe("openCore", () => {
  it("ingests in the worker thread and serves reads on the main connection", async () => {
    const home = tempDir();
    gitRepo(join(home, "repo"));
    write(join(home, ".claude", "projects", "-repo", "5e55a0b1-1111-4111-8111-111111111111.jsonl"), fixture("claude/main.jsonl", home));
    const dataDir = tempDir();
    const progress: number[] = [];
    const core = openCore({ home, dataDir }, { watch: false, intervalMs: 0, onProgress: (done) => progress.push(done) });
    try {
      expect(() => openCore({ home, dataDir })).toThrow(/another Tripup core is running/);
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
    const again = openCore({ home, dataDir }, { watch: false, intervalMs: 0 });
    await again.close();
  });

  it("sweeps when the watcher sees a new transcript", async () => {
    const home = tempDir();
    const projects = join(home, ".claude", "projects", "-repo");
    write(join(projects, "placeholder.txt"), "");
    const sweeps: number[] = [];
    const core = openCore({ home, dataDir: tempDir() }, { intervalMs: 0, debounceMs: 50, onSweep: (stats) => sweeps.push(stats.filesIngested) });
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
});
