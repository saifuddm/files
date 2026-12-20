import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { ProjectVia } from "@tripup/contracts";
import { isDirectory, readDirOrEmpty, readTextOrNull, realpathOrNull, statOrNull } from "../fs.ts";

/**
 * Maps a session's cwd to its project, the git repository's main working tree
 * (docs/ARCHITECTURE.md, Projects and scopes). Git metadata is read from files, the same answer as
 * `git rev-parse --git-common-dir` without a subprocess per cwd.
 */

export interface GitRoot {
  /** Realpath of the main working tree (the parent of the common git dir). */
  project: string;
  /** The working tree the path is in (a worktree root, or the project itself). */
  root: string;
  /** `origin` URL from the repository config, if any. */
  remoteUrl: string | null;
}

export interface Resolution {
  project: string;
  /** Only set when the cwd exists (the session root used for session_documents). */
  root: string | null;
  remoteUrl: string | null;
  via: ProjectVia;
}

/** A deleted worktree in a cwd: `~/.t3/worktrees/<Repo>/<id>` or `<repo>/.claude/worktrees/<id>`. */
const WORKTREE_IN_CWD = [/^(.*\/\.t3\/worktrees\/[^/]+\/[^/]+)(?:\/|$)/, /^(.*\/\.claude\/worktrees\/[^/]+)(?:\/|$)/];

/**
 * The working tree a session ran in, for matching its paths to project documents by relative path
 * (docs/ARCHITECTURE.md, Projects and scopes). The resolved root when its cwd still exists; for a
 * resolved session whose cwd is gone (a deleted worktree), inferred from the cwd: a known worktree
 * layout, the cwd itself when siblings under the same parent agreed on the project (each sibling is
 * a worktree root), or the project's main tree when the cwd is inside it. Null when none applies.
 */
export function sessionRoot(session: { root: string | null; cwd: string | null; via: string | null }, projectRoot: string | null): string | null {
  if (session.root) return session.root;
  const cwd = session.cwd;
  if (!cwd || !isAbsolute(cwd)) return null;
  for (const pattern of WORKTREE_IN_CWD) {
    const match = pattern.exec(cwd);
    if (match) return match[1]!;
  }
  if (session.via === "siblings") return cwd;
  if (projectRoot && (cwd === projectRoot || cwd.startsWith(`${projectRoot}/`))) return projectRoot;
  return null;
}

/** Finds the git repository an existing path belongs to; null when it is not in one. */
export function findGitRoot(path: string): GitRoot | null {
  let dir = realpathOrNull(path);
  if (!dir) return null;
  if (!isDirectory(dir)) dir = dirname(dir);
  for (;;) {
    const dotGit = join(dir, ".git");
    const stat = statOrNull(dotGit);
    if (stat?.isDirectory()) return { project: dir, root: dir, remoteUrl: readOrigin(dotGit) };
    if (stat?.isFile()) {
      const gitDir = readGitDirPointer(dotGit, dir);
      if (gitDir) {
        const common = readCommonDir(gitDir) ?? gitDir;
        // A worktree's common dir is `<project>/.git`; a submodule's is not, so it is its own project.
        const project = basename(common) === ".git" ? dirname(common) : dir;
        return { project: realpathOrNull(project) ?? project, root: dir, remoteUrl: readOrigin(common) };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function readGitDirPointer(dotGitFile: string, worktree: string): string | null {
  const match = /^gitdir:\s*(.+)$/m.exec(readTextOrNull(dotGitFile) ?? "");
  if (!match) return null;
  const target = match[1]!.trim();
  return isAbsolute(target) ? target : resolve(worktree, target);
}

function readCommonDir(gitDir: string): string | null {
  const content = readTextOrNull(join(gitDir, "commondir"))?.trim();
  if (!content) return null;
  return isAbsolute(content) ? content : resolve(gitDir, content);
}

function readOrigin(gitDir: string): string | null {
  const config = readTextOrNull(join(gitDir, "config"));
  if (!config) return null;
  const section = /\[remote "origin"\]([^[]*)/.exec(config);
  return section ? (/^\s*url\s*=\s*(.+)$/m.exec(section[1]!)?.[1]?.trim() ?? null) : null;
}

/** `git@github.com:a/b.git`, `https://github.com/a/b` → `github.com/a/b` */
export function normalizeRemote(url: string): string {
  return url
    .trim()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(/:(?!\d)/, "/")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

/**
 * Resolution with caches. Git resolutions of existing cwds are cached for the resolver's lifetime; inferred ones and failures are
 * never cached. Sibling scans are cached per parent until `newSweep()`.
 */
export class ProjectResolver {
  private readonly home: string;
  private readonly resolved = new Map<string, Resolution>();
  private siblings = new Map<string, string | null>();

  constructor(home: string) {
    this.home = home;
  }

  newSweep() {
    this.siblings = new Map();
  }

  /** `knownRemotes`: normalized origin URL → project root, for Codex `repository_url`. */
  resolve(cwd: string, gitRemote: string | null, knownRemotes: ReadonlyMap<string, string>): Resolution | null {
    const cached = this.resolved.get(cwd);
    if (cached) return cached;
    const result = this.resolveUncached(cwd, gitRemote, knownRemotes);
    // Only a git answer for an existing cwd depends on the cwd alone. Inferred answers (ancestor,
    // siblings, remote) depend on the session's remote and on what exists now, so they are recomputed.
    if (result?.via === "git") this.resolved.set(cwd, result);
    return result;
  }

  private resolveUncached(cwd: string, gitRemote: string | null, knownRemotes: ReadonlyMap<string, string>): Resolution | null {
    if (existsSync(cwd)) {
      const git = findGitRoot(cwd);
      return git ? { project: git.project, root: git.root, remoteUrl: git.remoteUrl, via: "git" } : null;
    }
    const ancestor = this.fromAncestor(cwd);
    if (ancestor) return ancestor;
    const sibling = this.fromSiblings(cwd);
    if (sibling) return { project: sibling, root: null, remoteUrl: null, via: "siblings" };
    if (gitRemote) {
      const project = knownRemotes.get(normalizeRemote(gitRemote));
      if (project) return { project, root: null, remoteUrl: gitRemote, via: "remote" };
    }
    return null;
  }

  /** A deleted path inside a repository (`<repo>/.claude/worktrees/x`) belongs to that repository. */
  private fromAncestor(cwd: string): Resolution | null {
    for (let dir = dirname(cwd); dir !== dirname(dir) && dir !== this.home; dir = dirname(dir)) {
      if (!existsSync(dir)) continue;
      const git = findGitRoot(dir);
      return git ? { project: git.project, root: null, remoteUrl: git.remoteUrl, via: "ancestor" } : null;
    }
    return null;
  }

  /** Existing siblings under the same parent that resolve through git, when they all agree. */
  private fromSiblings(cwd: string): string | null {
    const parent = dirname(cwd);
    if (this.siblings.has(parent)) return this.siblings.get(parent)!;
    let agreed: string | null = null;
    let conflict = false;
    for (const name of readDirOrEmpty(parent)) {
      const sibling = join(parent, name);
      if (!isDirectory(sibling)) continue;
      const git = findGitRoot(sibling);
      if (!git || git.project === parent || git.root !== sibling) continue;
      if (agreed === null) agreed = git.project;
      else if (agreed !== git.project) {
        conflict = true;
        break;
      }
    }
    const result = conflict ? null : agreed;
    this.siblings.set(parent, result);
    return result;
  }
}
