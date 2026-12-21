import { chmodSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverGlobalDocuments, MAX_DOCUMENT_BYTES } from "../src/catalog/discover.ts";
import { markdownSections } from "../src/catalog/markdown.ts";
import { fileUsage } from "../src/tripups/files.ts";
import { documentUsage } from "../src/tripups/usage.ts";
import { fixture, gitRepo, gitWorktree, newSweeper, tempDir, write } from "./helpers.ts";

describe("markdownSections", () => {
  it("covers each heading to the next heading of the same or higher level, skipping front matter and code", () => {
    const text = ["---", "name: x", "# not a heading", "---", "# Title", "intro", "## A", "```sh", "# comment", "```", "## B", "text", "### B1", "end", ""].join("\n");
    expect(markdownSections(text)).toEqual([
      { idx: 0, level: 1, title: "Title", startLine: 5, endLine: 14 },
      { idx: 1, level: 2, title: "A", startLine: 7, endLine: 10 },
      { idx: 2, level: 2, title: "B", startLine: 11, endLine: 14 },
      { idx: 3, level: 3, title: "B1", startLine: 13, endLine: 14 },
    ]);
  });
});

describe("global document discovery", () => {
  it("follows skill symlinks, dedupes by realpath, and marks plugin and synced skills read-only", () => {
    const home = tempDir();
    const demo = join(home, ".agents", "skills", "demo");
    write(join(demo, "SKILL.md"), "# Demo\n");
    write(join(demo, "references", "api.md"), "# API\n");
    write(join(demo, "assets", "logo.png"), "png");
    write(join(demo, ".cache", "x.md"), "hidden");
    write(join(home, ".claude", "skills", ".trash", "old", "SKILL.md"), "# Old\n");
    symlinkSync(demo, join(home, ".claude", "skills", "demo"));
    write(join(home, ".claude", "skills", "synced", "org_1", "morning", "SKILL.md"), "# Morning\n");
    write(join(home, ".claude", "plugins", "cache", "market", "cf", "1.0.0", "skills", "wrangler", "SKILL.md"), "# Wrangler\n");
    write(join(home, ".claude", "CLAUDE.md"), "# Global\n");

    const docs = discoverGlobalDocuments(home).map((d) => ({ rel: d.relPath, kind: d.kind, skill: d.skillName, readOnly: d.readOnly }));
    expect(docs).toEqual([
      { rel: ".claude/CLAUDE.md", kind: "instructions", skill: null, readOnly: false },
      { rel: ".agents/skills/demo/SKILL.md", kind: "skill_file", skill: "demo", readOnly: false },
      { rel: ".agents/skills/demo/references/api.md", kind: "skill_file", skill: "demo", readOnly: false },
      { rel: ".claude/skills/synced/org_1/morning/SKILL.md", kind: "skill_file", skill: "morning", readOnly: true },
      { rel: ".claude/plugins/cache/market/cf/1.0.0/skills/wrangler/SKILL.md", kind: "skill_file", skill: "wrangler", readOnly: true },
    ]);
  });
});

describe("catalog sync", () => {
  it("versions documents by content hash with line counts and sections, and marks removed ones gone", async () => {
    const home = tempDir();
    const skill = join(home, ".agents", "skills", "demo", "SKILL.md");
    write(skill, "# Demo\n\n## Steps\n1. a\n");
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    writeFileSync(skill, "# Demo\n\n## Steps\n1. a\n2. b\n\n## Notes\nx\n");
    write(join(home, ".agents", "skills", "demo", "old.md"), "old\n");
    await sweeper.sweep();
    rmSync(join(home, ".agents", "skills", "demo", "old.md"));
    const { stats } = await sweeper.sweep();
    expect(stats.documentsChanged).toBe(1);

    expect(all("SELECT v.line_count FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE d.rel_path LIKE '%SKILL.md' ORDER BY v.id")).toEqual([
      { line_count: 4 },
      { line_count: 8 },
    ]);
    expect(
      all(
        `SELECT s.title, s.start_line, s.end_line FROM sections s JOIN documents d ON d.current_hash = (SELECT hash FROM document_versions WHERE id = s.version_id)
         ORDER BY s.idx`,
      ),
    ).toEqual([
      { title: "Demo", start_line: 1, end_line: 8 },
      { title: "Steps", start_line: 3, end_line: 6 },
      { title: "Notes", start_line: 7, end_line: 8 },
    ]);
    expect(all("SELECT rel_path, gone_at IS NOT NULL AS gone FROM documents ORDER BY rel_path")).toEqual([
      { rel_path: ".agents/skills/demo/SKILL.md", gone: 0 },
      { rel_path: ".agents/skills/demo/old.md", gone: 1 },
    ]);
  });

  it("records the documents a worktree session actually had", async () => {
    const home = tempDir();
    const repo = join(home, "repo");
    gitRepo(repo);
    write(join(repo, "AGENTS.md"), "# Main\n");
    const worktree = join(home, ".t3", "worktrees", "repo", "t3-1");
    gitWorktree(repo, worktree, "t3-1");
    write(join(worktree, "AGENTS.md"), "# Older copy\nwithout the fix\n");
    write(join(worktree, ".agents", "skills", "branch-only", "SKILL.md"), "# Branch\n");
    const session = "5e55a0b1-1111-4111-8111-111111111111";
    write(join(home, ".claude", "projects", "-wt", `${session}.jsonl`), fixture("claude/main.jsonl", home).replaceAll(`${home}/repo`, worktree));

    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(all("SELECT root, project_via FROM sessions")).toEqual([{ root: worktree, project_via: "git" }]);
    expect(
      all(
        `SELECT d.rel_path, sd.hash = d.current_hash AS same_as_main, v.line_count FROM session_documents sd
         JOIN documents d ON d.id = sd.document_id JOIN document_versions v ON v.document_id = d.id AND v.hash = sd.hash ORDER BY d.rel_path`,
      ),
    ).toEqual([
      { rel_path: ".agents/skills/branch-only/SKILL.md", same_as_main: null, line_count: 1 },
      { rel_path: "AGENTS.md", same_as_main: 0, line_count: 2 },
    ]);
  });
});

describe("catalog observations and session captures", () => {
  it("records every content transition at the time it was observed, A → B → A and removal", async () => {
    const home = tempDir();
    const skill = join(home, ".agents", "skills", "demo", "SKILL.md");
    write(skill, "# A\n");
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    writeFileSync(skill, "# B\nlonger\n");
    await sweeper.sweep();
    writeFileSync(skill, "# A\n");
    await sweeper.sweep();
    rmSync(skill);
    await sweeper.sweep();
    const rows = all<{ hash: string | null; observed_at: string }>("SELECT hash, observed_at FROM document_observations ORDER BY rowid");
    const versions = all<{ hash: string; line_count: number }>("SELECT hash, line_count FROM document_versions ORDER BY id");
    const a = versions[0]!.hash;
    const b = versions[1]!.hash;
    expect(rows.map((row) => row.hash)).toEqual([a, b, a, null]);
    expect([...rows].sort((x, y) => x.observed_at.localeCompare(y.observed_at)).map((row) => row.hash)).toEqual([a, b, a, null]);
    expect(all("SELECT current_hash, gone_at IS NOT NULL AS gone FROM documents")).toEqual([{ current_hash: null, gone: 1 }]);
  });

  it("records content too large to read as an unknown transition, not as the old content", async () => {
    const home = tempDir();
    const skill = join(home, ".agents", "skills", "demo", "SKILL.md");
    write(skill, "# A\n");
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    writeFileSync(skill, "x".repeat(MAX_DOCUMENT_BYTES + 1));
    await sweeper.sweep();
    expect(all<{ hash: string | null }>("SELECT hash FROM document_observations ORDER BY rowid").map((row) => row.hash === null)).toEqual([false, true]);
    expect(all("SELECT current_hash, gone_at FROM documents")).toEqual([{ current_hash: null, gone_at: null }]);
  });

  it("waits to capture a main-checkout session while a changed document cannot be read", async () => {
    const home = tempDir();
    const repo = join(home, "repo");
    gitRepo(repo);
    const agents = join(repo, "AGENTS.md");
    write(agents, "# v1\n");
    write(join(home, ".claude", "projects", "-repo", "aaaaaaaa-0000-4000-8000-000000000001.jsonl"), fixture("claude/main.jsonl", home));
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    // AGENTS.md changes and cannot be read when a new session arrives.
    writeFileSync(agents, "# v2\nchanged\n");
    chmodSync(agents, 0o000);
    const second = "aaaaaaaa-0000-4000-8000-000000000002";
    write(join(home, ".claude", "projects", "-repo", `${second}.jsonl`), fixture("claude/main.jsonl", home));
    try {
      await sweeper.sweep();
      expect(all("SELECT documents_captured_at FROM sessions WHERE external_id = ?", second)).toEqual([{ documents_captured_at: null }]);
    } finally {
      chmodSync(agents, 0o644);
    }
    await sweeper.sweep();
    expect(
      all(
        `SELECT v.line_count FROM session_documents sd JOIN sessions s ON s.id = sd.session_id JOIN document_versions v ON v.document_id = sd.document_id AND v.hash = sd.hash
         WHERE s.external_id = ?`,
        second,
      ),
    ).toEqual([{ line_count: 2 }]);
  });

  it("captures a document removed from the main checkout as absent", async () => {
    const home = tempDir();
    const repo = join(home, "repo");
    gitRepo(repo);
    write(join(repo, "AGENTS.md"), "# Main\n");
    write(join(home, ".claude", "projects", "-repo", "aaaaaaaa-0000-4000-8000-000000000001.jsonl"), fixture("claude/main.jsonl", home));
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    rmSync(join(repo, "AGENTS.md"));
    write(join(home, ".claude", "projects", "-repo", "aaaaaaaa-0000-4000-8000-000000000002.jsonl"), fixture("claude/main.jsonl", home));
    await sweeper.sweep();
    expect(all("SELECT s.external_id, sd.hash IS NOT NULL AS present FROM session_documents sd JOIN sessions s ON s.id = sd.session_id ORDER BY s.external_id")).toEqual([
      { external_id: "aaaaaaaa-0000-4000-8000-000000000001", present: 1 },
      { external_id: "aaaaaaaa-0000-4000-8000-000000000002", present: 0 },
    ]);
  });

  it("redoes a session's capture when the main transcript replaces the subagent's cwd", async () => {
    const home = tempDir();
    const repo = join(home, "repo");
    gitRepo(repo);
    write(join(repo, "AGENTS.md"), "# Main\n");
    const worktree = join(home, ".t3", "worktrees", "repo", "t3-1");
    gitWorktree(repo, worktree, "t3-1");
    write(join(worktree, "AGENTS.md"), "# Worktree copy\n");
    const session = "5e55a0b1-1111-4111-8111-111111111111";
    const dir = join(home, ".claude", "projects", "-wt");
    // The subagent transcript (cwd: main checkout) is seen first.
    write(join(dir, session, "subagents", "agent-a1.jsonl"), fixture("claude/subagent.jsonl", home));
    const { sweeper, all } = newSweeper(home);
    await sweeper.sweep();
    expect(all("SELECT root FROM sessions")).toEqual([{ root: repo }]);
    write(join(dir, `${session}.jsonl`), fixture("claude/main.jsonl", home).replaceAll(`${home}/repo`, worktree));
    await sweeper.sweep();
    expect(all("SELECT root FROM sessions")).toEqual([{ root: worktree }]);
    expect(
      all(`SELECT v.line_count, sd.hash = d.current_hash AS same_as_main FROM session_documents sd JOIN documents d ON d.id = sd.document_id
           JOIN document_versions v ON v.document_id = d.id AND v.hash = sd.hash WHERE d.rel_path = 'AGENTS.md'`),
    ).toEqual([{ line_count: 1, same_as_main: 0 }]);
  });
});

describe("usage counts", () => {
  it("gives Files and Skills and docs the same reads of a skill: failed reads left out, a worktree's read of the main checkout counted", async () => {
    const home = tempDir();
    const repo = join(home, "repo");
    gitRepo(repo);
    const skill = join(repo, ".agents", "skills", "demo", "SKILL.md");
    write(skill, "# Demo\nUse it.\n");
    const worktree = join(home, ".t3", "worktrees", "repo", "t3-1");
    gitWorktree(repo, worktree, "t3-1");
    /** A Claude session in `cwd` that reads `path` once per result, `true` meaning the tool failed. */
    const session = (id: string, cwd: string, path: string, failed: boolean[]) => {
      const base = { cwd, sessionId: id, isSidechain: false };
      const lines: unknown[] = [];
      let parent: string | null = null;
      failed.forEach((isError, i) => {
        const tool = { type: "tool_use", id: `${id}-t${i}`, name: "Read", input: { file_path: path } };
        lines.push({ ...base, type: "assistant", uuid: `${id}-a${i}`, parentUuid: parent, timestamp: `2026-12-01T10:00:0${i * 2}.000Z`, message: { id: `${id}-m${i}`, type: "message", role: "assistant", content: [tool] } });
        const result = isError ? { is_error: true, content: "<tool_use_error>EACCES: permission denied</tool_use_error>" } : { content: "     1\t# Demo\n     2\tUse it." };
        lines.push({ ...base, type: "user", uuid: `${id}-r${i}`, parentUuid: `${id}-a${i}`, timestamp: `2026-12-01T10:00:0${i * 2 + 1}.000Z`, message: { role: "user", content: [{ tool_use_id: tool.id, type: "tool_result", ...result }] } });
        parent = `${id}-r${i}`;
      });
      write(join(home, ".claude", "projects", `-${id}`, `${id}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    };
    session("5e55a0b1-2222-4222-8222-000000000001", repo, skill, [false, true]);
    // A worktree session reading the main checkout's copy by its absolute path.
    session("5e55a0b1-2222-4222-8222-000000000002", worktree, skill, [false]);

    const { sweeper, db, all } = newSweeper(home);
    await sweeper.sweep();
    const projectId = all<{ id: number }>("SELECT id FROM projects")[0]!.id;
    const doc = documentUsage(db, { kind: "project", projectId }).find((d) => d.document.relPath === ".agents/skills/demo/SKILL.md")!;
    const file = fileUsage(db, projectId).files.find((f) => f.relPath === ".agents/skills/demo/SKILL.md")!;
    expect([doc.touches, doc.reads, doc.sessions, doc.readMapping.mapped + doc.readMapping.changedSince + doc.readMapping.rangeUnknown]).toEqual([3, 2, 2, 2]);
    expect([file.touches, file.reads, file.sessions]).toEqual([2, 2, 2]);
  });
});
