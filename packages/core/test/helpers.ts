import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach } from "vitest";
import { openDatabase } from "../src/db/open.ts";
import type { ProviderId } from "@tripup/contracts";
import { Sweeper, type SweepOptions } from "../src/ingest/sweep.ts";
import { ProviderError, type Provider, type Providers } from "../src/providers/index.ts";
import { DB_FILE_NAME } from "../src/paths.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

/** A fresh temp dir (realpath'd, since macOS tmp is a symlink), removed after the test. */
export function tempDir(prefix = "tripup-test-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function write(path: string, content: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A fixture file with `{{HOME}}` replaced by the test's home directory. */
export function fixture(name: string, home: string): string {
  return readFileSync(join(import.meta.dirname, "fixtures", name), "utf8").replaceAll("{{HOME}}", home);
}

/** A repository with a `.git` directory and an `origin` remote. */
export function gitRepo(dir: string, remote: string | null = null) {
  write(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  write(join(dir, ".git", "config"), remote ? `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${remote}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : "[core]\n");
}

/** A linked worktree of `repo` at `dir`, laid out the way `git worktree add` does. */
export function gitWorktree(repo: string, dir: string, name: string) {
  const admin = join(repo, ".git", "worktrees", name);
  write(join(admin, "commondir"), "../..\n");
  write(join(admin, "gitdir"), `${join(dir, ".git")}\n`);
  write(join(dir, ".git"), `gitdir: ${relative(dir, admin)}\n`);
}

export function newSweeper(home: string, options: SweepOptions = {}) {
  const dataDir = tempDir("tripup-data-");
  const sweeper = new Sweeper({ home, dataDir }, { providers: fakeProviders(), ...options });
  // A second connection, as the core's main thread has; WAL lets it read what the sweeper wrote.
  const db = openDatabase(join(dataDir, DB_FILE_NAME), { readOnly: true });
  cleanups.push(() => {
    db.close();
    sweeper.close();
  });
  const all = <T = Record<string, unknown>>(sql: string, ...params: Array<string | number | null>) => db.prepare(sql).all(...params) as T[];
  const get = <T = Record<string, unknown>>(sql: string, ...params: Array<string | number | null>) => db.prepare(sql).get(...params) as T;
  return { sweeper, db, dataDir, all, get };
}

/** A provider that answers from a script: each generate() takes the next reply (text, or an Error to throw). */
export function fakeProvider(id: ProviderId, replies: Array<string | Error> = [], options: { local?: boolean; installed?: boolean; hang?: boolean } = {}) {
  const prompts: string[] = [];
  /** Signals of calls that were cancelled (hang mode). */
  const signals: AbortSignal[] = [];
  const installed = options.installed ?? true;
  const provider: Provider & { prompts: string[]; signals: AbortSignal[] } = {
    id,
    local: options.local ?? id === "ollama",
    prompts,
    signals,
    async status() {
      return { id, installed, signedIn: installed, version: installed ? "1.0.0" : null, local: options.local ?? id === "ollama", detail: null };
    },
    async models() {
      return [{ id: "fake-model", label: "Fake", isDefault: true, local: options.local ?? id === "ollama" }];
    },
    async isLocalModel() {
      return options.local ?? id === "ollama";
    },
    async defaultModel() {
      return "fake-model";
    },
    async generate(request) {
      prompts.push(request.prompt);
      if (options.hang) {
        // Answers only when cancelled, like a CLI killed by the core on close.
        await new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true }));
        signals.push(request.signal!);
        throw new ProviderError("cancelled", null);
      }
      const reply = replies.shift();
      if (reply === undefined) throw new ProviderError("no scripted reply left", null);
      if (reply instanceof Error) throw reply;
      return { json: reply, raw: `raw:${reply}` };
    },
  };
  return provider;
}

/** Providers that are all absent unless overridden: no test ever runs a real CLI. */
export function fakeProviders(overrides: Partial<Providers> = {}): Providers {
  return {
    claude: fakeProvider("claude", [], { installed: false }),
    codex: fakeProvider("codex", [], { installed: false }),
    ollama: fakeProvider("ollama", [], { installed: false }),
    ...overrides,
  };
}

/** A Claude transcript in `repo` where the agent reads the given files, runs npm, and the user corrects it. */
export function readThenCorrected(home: string, id: string, day: string, reads: string[], correction: string) {
  const cwd = join(home, "repo");
  const base = { cwd, sessionId: id, isSidechain: false };
  const typed = (uuid: string, parent: string | null, at: string, content: string) => ({
    ...base, type: "user", uuid, parentUuid: parent, timestamp: `${day}T10:00:${at}.000Z`, userType: "external", promptSource: "typed", origin: { kind: "human" }, message: { role: "user", content },
  });
  const tools = [...reads.map((path, i) => ({ id: `${id}-r${i}`, name: "Read", input: { file_path: join(cwd, path) }, result: "     1\tok" })), { id: `${id}-x`, name: "Bash", input: { command: "npm install" }, result: "ok" }];
  const lines: unknown[] = [typed(`${id}-u1`, null, "00", "set up the project")];
  let parent = `${id}-u1`;
  tools.forEach((tool, i) => {
    const at = String(i * 2 + 1).padStart(2, "0");
    lines.push({ ...base, type: "assistant", uuid: `${id}-a${i}`, parentUuid: parent, timestamp: `${day}T10:00:${at}.000Z`, message: { id: `${id}-m${i}`, type: "message", role: "assistant", content: [{ type: "tool_use", id: tool.id, name: tool.name, input: tool.input }] } });
    lines.push({ ...base, type: "user", uuid: `${id}-t${i}`, parentUuid: `${id}-a${i}`, timestamp: `${day}T10:00:${String(i * 2 + 2).padStart(2, "0")}.000Z`, message: { role: "user", content: [{ tool_use_id: tool.id, type: "tool_result", content: tool.result }] } });
    parent = `${id}-t${i}`;
  });
  lines.push(typed(`${id}-u2`, parent, "50", correction));
  write(join(home, ".claude", "projects", "-repo", `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
}

