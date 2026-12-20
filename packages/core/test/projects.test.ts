import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findGitRoot, normalizeRemote, ProjectResolver, sessionRoot } from "../src/projects/resolve.ts";
import { gitRepo, gitWorktree, tempDir, write } from "./helpers.ts";

const NO_REMOTES = new Map<string, string>();

function layout() {
  const home = tempDir();
  const repo = join(home, "Documents", "Backbone");
  gitRepo(repo, "git@github.com:AppearAI/Backbone.git");
  const worktrees = join(home, ".t3", "worktrees", "Backbone");
  gitWorktree(repo, join(worktrees, "t3-aaaa"), "t3-aaaa");
  gitWorktree(repo, join(worktrees, "t3-bbbb"), "t3-bbbb");
  mkdirSync(join(worktrees, "t3-aaaa", "apps", "web"), { recursive: true });
  return { home, repo, worktrees };
}

describe("findGitRoot", () => {
  it("maps a worktree subdirectory to the main repository", () => {
    const { repo, worktrees } = layout();
    expect(findGitRoot(join(worktrees, "t3-aaaa", "apps", "web"))).toEqual({
      project: repo,
      root: join(worktrees, "t3-aaaa"),
      remoteUrl: "git@github.com:AppearAI/Backbone.git",
    });
    expect(findGitRoot(repo)).toEqual({ project: repo, root: repo, remoteUrl: "git@github.com:AppearAI/Backbone.git" });
  });

  it("treats a submodule as its own project", () => {
    const { repo } = layout();
    const sub = join(repo, "vendor", "lib");
    write(join(repo, ".git", "modules", "lib", "HEAD"), "ref: refs/heads/main\n");
    write(join(sub, ".git"), "gitdir: ../../.git/modules/lib\n");
    expect(findGitRoot(sub)?.project).toBe(sub);
  });

  it("returns null outside a repository", () => {
    expect(findGitRoot(tempDir())).toBeNull();
  });
});

describe("ProjectResolver", () => {
  it("resolves existing paths through git", () => {
    const { home, repo, worktrees } = layout();
    expect(new ProjectResolver(home).resolve(join(worktrees, "t3-bbbb"), null, NO_REMOTES)).toEqual({
      project: repo,
      root: join(worktrees, "t3-bbbb"),
      remoteUrl: "git@github.com:AppearAI/Backbone.git",
      via: "git",
    });
  });

  it("resolves a deleted worktree by its agreeing siblings", () => {
    const { home, repo, worktrees } = layout();
    expect(new ProjectResolver(home).resolve(join(worktrees, "t3-deleted"), null, NO_REMOTES)).toEqual({
      project: repo,
      root: null,
      remoteUrl: null,
      via: "siblings",
    });
  });

  it("leaves a missing path unassigned when siblings disagree", () => {
    const { home, worktrees } = layout();
    const other = join(home, "Documents", "Other");
    gitRepo(other);
    gitWorktree(other, join(worktrees, "t3-cccc"), "t3-cccc");
    expect(new ProjectResolver(home).resolve(join(worktrees, "t3-deleted"), null, NO_REMOTES)).toBeNull();
  });

  it("resolves a deleted path inside a repository by its ancestor", () => {
    const { home, repo } = layout();
    expect(new ProjectResolver(home).resolve(join(repo, ".claude", "worktrees", "gone"), null, NO_REMOTES)?.via).toBe("ancestor");
  });

  it("falls back to the Codex repository URL", () => {
    const { home, repo } = layout();
    const remotes = new Map([[normalizeRemote("git@github.com:AppearAI/Backbone.git"), repo]]);
    expect(new ProjectResolver(home).resolve("/nowhere/at/all", "https://github.com/AppearAI/Backbone", remotes)).toEqual({
      project: repo,
      root: null,
      remoteUrl: "https://github.com/AppearAI/Backbone",
      via: "remote",
    });
  });

  it("does not reuse a remote fallback for the same cwd with another remote", () => {
    const home = tempDir();
    const a = join(home, "a");
    const b = join(home, "b");
    const remotes = new Map([
      [normalizeRemote("git@github.com:me/a.git"), a],
      [normalizeRemote("git@github.com:me/b.git"), b],
    ]);
    const resolver = new ProjectResolver(home);
    expect(resolver.resolve("/nowhere/x", "git@github.com:me/a.git", remotes)?.project).toBe(a);
    expect(resolver.resolve("/nowhere/x", "git@github.com:me/b.git", remotes)?.project).toBe(b);
  });

  it("never caches a failure", () => {
    const home = tempDir();
    const parent = join(home, ".t3", "worktrees", "App");
    const resolver = new ProjectResolver(home);
    expect(resolver.resolve(join(parent, "gone"), null, NO_REMOTES)).toBeNull();
    const repo = join(home, "App");
    gitRepo(repo);
    gitWorktree(repo, join(parent, "alive"), "alive");
    resolver.newSweep();
    expect(resolver.resolve(join(parent, "gone"), null, NO_REMOTES)?.project).toBe(repo);
  });
});

describe("normalizeRemote", () => {
  it("compares ssh and https forms", () => {
    expect(normalizeRemote("git@github.com:AppearAI/Backbone.git")).toBe("github.com/appearai/backbone");
    expect(normalizeRemote("https://github.com/AppearAI/Backbone")).toBe("github.com/appearai/backbone");
    expect(normalizeRemote("ssh://git@github.com:22/AppearAI/Backbone.git")).toBe("github.com:22/appearai/backbone");
  });
});

describe("sessionRoot", () => {
  it("infers the working tree of a deleted worktree from the cwd", () => {
    const base = { root: null, via: "ancestor" };
    expect(sessionRoot({ ...base, root: "/live/root", cwd: "/x" }, "/code/app")).toBe("/live/root");
    expect(sessionRoot({ ...base, cwd: "/Users/me/.t3/worktrees/Backbone/t3-abc/apps/web", via: "siblings" }, "/code/Backbone")).toBe("/Users/me/.t3/worktrees/Backbone/t3-abc");
    expect(sessionRoot({ ...base, cwd: "/code/app/.claude/worktrees/fix-1/src" }, "/code/app")).toBe("/code/app/.claude/worktrees/fix-1");
    // Siblings agreed on the project: each sibling is a worktree root, so the cwd is one.
    expect(sessionRoot({ ...base, cwd: "/Users/me/wt/app-2", via: "siblings" }, "/code/app")).toBe("/Users/me/wt/app-2");
    // A deleted directory inside the main checkout is in the main tree.
    expect(sessionRoot({ ...base, cwd: "/code/app/tmp/gone" }, "/code/app")).toBe("/code/app");
    expect(sessionRoot({ ...base, cwd: "/elsewhere/gone", via: "remote" }, "/code/app")).toBeNull();
    expect(sessionRoot({ ...base, cwd: null }, "/code/app")).toBeNull();
  });
});
