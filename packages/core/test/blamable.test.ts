import { execFileSync } from "node:child_process";
import { realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isSecretPath, resolveProjectFile, TrackedFiles } from "../src/detect/blamable.ts";
import { openDatabase } from "../src/db/open.ts";
import { shareablePaths } from "../src/fixes/prompt.ts";
import { FixRejected, planChanges } from "../src/fixes/targets.ts";
import { tempDir, write } from "./helpers.ts";

/** A git repository with tracked docs, an untracked file, a tracked secret, and symlinks out of it and onto other files. */
function repo() {
  const home = tempDir();
  const root = join(home, "repo");
  write(join(root, "docs", "setup.md"), "Run npm install.\n");
  write(join(root, "docs", "other.md"), "Other.\n");
  write(join(root, "notes.md"), "untracked\n");
  write(join(root, ".env-prod"), "TOKEN=x\n");
  write(join(home, "outside.md"), "outside\n");
  execFileSync("git", ["init", "-q", root]);
  symlinkSync(join(home, "outside.md"), join(root, "docs", "out.md"));
  symlinkSync(join(root, "notes.md"), join(root, "docs", "alias.md"));
  execFileSync("git", ["-C", root, "add", "-f", "docs/setup.md", "docs/other.md", ".env-prod", "docs/out.md", "docs/alias.md"]);
  return { home, root: realpathSync(root) };
}

describe("blamable files", () => {
  it("resolves a project file only to a tracked, blamable file inside its own root", () => {
    const { root } = repo();
    const tracked = new TrackedFiles();
    expect(resolveProjectFile("docs/setup.md", [root], tracked)).toBe(join(root, "docs", "setup.md"));
    expect(resolveProjectFile("notes.md", [root], tracked)).toBeNull(); // untracked
    expect(resolveProjectFile(".env-prod", [root], tracked)).toBeNull(); // a secret, even tracked
    expect(resolveProjectFile("docs/out.md", [root], tracked)).toBeNull(); // tracked symlink out of the project
    expect(resolveProjectFile("docs/alias.md", [root], tracked)).toBeNull(); // tracked symlink onto an untracked file
    expect(resolveProjectFile("../outside.md", [root], tracked)).toBeNull();
    // A checkout that is not a git working tree is skipped for the next root.
    expect(resolveProjectFile("docs/setup.md", [tempDir(), root], tracked)).toBe(join(root, "docs", "setup.md"));
    for (const name of [".env", ".env.local", ".env-prod", ".envrc", "id_ed25519", "server.pem", "secrets.yaml"]) expect(isSecretPath(name), name).toBe(true);
    expect(isSecretPath("environment.ts")).toBe(false);
  });

  it("lets a fix prompt show only those project files, and global catalog documents", () => {
    const { home, root } = repo();
    const db = openDatabase(join(tempDir(), "tripup.db"));
    try {
      const skill = join(realpathSync(home), "SKILL.md");
      write(skill, "# Skill\n");
      db.exec(`INSERT INTO projects (id, root, name, created_at) VALUES (1, '${root}', 'repo', '2026-01-01');
        INSERT INTO documents (scope, path, rel_path, kind, first_observed_at) VALUES ('global', '${skill}', 'SKILL.md', 'skill_file', '2026-01-01');`);
      const shareable = shareablePaths(db);
      expect(shareable(join(root, "docs", "setup.md"))).toBe(true);
      expect(shareable(join(root, "notes.md"))).toBe(false);
      expect(shareable(join(root, ".env-prod"))).toBe(false);
      expect(shareable(join(root, "docs", "out.md"))).toBe(false); // not its own path
      expect(shareable(skill)).toBe(true);
      expect(shareable(join(realpathSync(home), "outside.md"))).toBe(false); // not a catalog document
    } finally {
      db.close();
    }
  });

  it("lets a misled_by_file fix change only its own blamed file, never another proposal's or an untracked one", () => {
    const { root } = repo();
    const db = openDatabase(join(tempDir(), "tripup.db"));
    try {
      db.exec(`INSERT INTO projects (id, root, name, created_at) VALUES (1, '${root}', 'repo', '2026-01-01');
        INSERT INTO fix_proposals (tripup_key, detector, scope_project_id, subject, status, provider, prompt, created_at, updated_at)
          VALUES ('k', 'misled_by_file', 1, 'docs/other.md', 'ready', 'claude', 'p', '2026', '2026');`);
      const edit = (rel: string) => ({ kind: "file_edit" as const, summary: "s", rationale: "r", changes: [{ path: join(root, rel), edits: [{ oldText: rel === "notes.md" ? "untracked" : rel === "docs/setup.md" ? "npm" : "Other", newText: "x" }] }] });
      const scope = { kind: "project" as const, projectId: 1 };
      expect(planChanges(db, scope, edit("docs/setup.md"), "docs/setup.md").map((c) => c.path)).toEqual([join(root, "docs", "setup.md")]);
      expect(() => planChanges(db, scope, edit("docs/other.md"), "docs/setup.md")).toThrow(FixRejected);
      expect(() => planChanges(db, scope, edit("notes.md"), "notes.md")).toThrow(FixRejected);
      expect(() => planChanges(db, scope, edit("docs/setup.md"), null)).toThrow(FixRejected);
    } finally {
      db.close();
    }
  });
});
