import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach } from "vitest";
import { openDatabase } from "../src/db/open.ts";
import { Sweeper } from "../src/ingest/sweep.ts";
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

export function newSweeper(home: string) {
  const dataDir = tempDir("tripup-data-");
  const sweeper = new Sweeper({ home, dataDir });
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
