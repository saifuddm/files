import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FixProposalOutput, TripupDetail } from "@tripup/contracts";
import { openDatabase } from "../src/db/open.ts";
import { applyChanges, atomicWrite, revertChanges } from "../src/fixes/apply.ts";
import { unifiedDiff } from "../src/fixes/diff.ts";
import { fixPrompt, promptContext } from "../src/fixes/prompt.ts";
import { applyEdits, normalizeProviderOutput, planChanges, sha256 } from "../src/fixes/targets.ts";
import { tempDir, write } from "./helpers.ts";

/** A catalog with one user skill (two files), one plugin skill (read-only), and a file outside the catalog. */
function setup() {
  const root = tempDir();
  const db = openDatabase(join(tempDir(), "tripup.db"));
  const skillDir = join(root, ".agents", "skills", "demo");
  const pluginDir = join(root, ".claude", "plugins", "cache", "m", "p", "1.0.0", "skills", "tool");
  const files = {
    skill: join(skillDir, "SKILL.md"),
    ref: join(skillDir, "references", "api.md"),
    plugin: join(pluginDir, "SKILL.md"),
    outside: join(root, "notes.md"),
  };
  write(files.skill, "# Demo\nUse the API.\nUse the API.\nDone.\n");
  write(files.ref, "# API\nCall it.\n");
  write(files.plugin, "# Tool\n");
  write(files.outside, "private\n");
  const insert = db.prepare(
    "INSERT INTO documents (scope, path, rel_path, kind, skill_name, skill_dir, read_only, first_observed_at) VALUES ('global', ?, ?, 'skill_file', ?, ?, ?, '2026-01-01')",
  );
  insert.run(files.skill, "x", "demo", skillDir, 0);
  insert.run(files.ref, "x", "demo", skillDir, 0);
  insert.run(files.plugin, "x", "tool", pluginDir, 1);
  const plan = (changes: FixProposalOutput["changes"]) => planChanges(db, { kind: "global" }, { kind: "skill_edit", summary: "s", rationale: "r", changes });
  return { root, db, skillDir, files, plan, backups: join(root, "backups") };
}

describe("fix targets", () => {
  it("applies each oldText exactly once and refuses missing, ambiguous, empty, or overlapping ones", () => {
    expect(applyEdits("f", "a b c", [{ oldText: "c", newText: "C" }, { oldText: "a", newText: "A" }])).toBe("A b C");
    expect(() => applyEdits("f", "a a", [{ oldText: "a", newText: "b" }])).toThrow(/matches more than once/);
    expect(() => applyEdits("f", "abc", [{ oldText: "x", newText: "y" }])).toThrow(/not found/);
    expect(() => applyEdits("f", "abc", [{ oldText: "", newText: "y" }])).toThrow(/empty oldText/);
    expect(() => applyEdits("f", "abcd", [{ oldText: "abc", newText: "" }, { oldText: "bcd", newText: "" }])).toThrow(/overlap/);
  });

  it("normalizes the provider shape: edits for existing files, newContent only for new ones", () => {
    const base = { kind: "doc_edit" as const, summary: "s", rationale: "r" };
    expect(normalizeProviderOutput({ ...base, changes: [{ path: "/a", edits: [], newContent: "x" }] }).changes).toEqual([{ path: "/a", newContent: "x" }]);
    expect(() => normalizeProviderOutput({ ...base, changes: [{ path: "/a", edits: [{ oldText: "a", newText: "b" }], newContent: "x" }] })).toThrow(/not both/);
    expect(() => normalizeProviderOutput({ ...base, changes: [{ path: "/a", edits: [], newContent: null }] })).toThrow(/at least one edit/);
  });

  it("only targets writable catalog documents in scope, after realpath", () => {
    const { root, files, skillDir, plan } = setup();
    const edit = (path: string) => [{ path, edits: [{ oldText: "#", newText: "##" }] }];
    expect(plan(edit(files.skill))[0]).toMatchObject({ path: files.skill, newFile: false, baseHash: sha256(readFileSync(files.skill, "utf8")) });
    expect(() => plan(edit(files.outside))).toThrow(/not a catalog document/);
    expect(() => plan(edit(files.plugin))).toThrow(/read-only/);
    expect(() => plan(edit("references/api.md"))).toThrow(/must be absolute/);
    // `..` segments and symlinks resolve before the check.
    expect(() => plan(edit(join(skillDir, "..", "..", "..", "notes.md")))).toThrow(/not a catalog document/);
    symlinkSync(files.outside, join(skillDir, "link.md"));
    expect(() => plan(edit(join(skillDir, "link.md")))).toThrow(/not a catalog document/);
    expect(plan(edit(join(skillDir, "references", "..", "SKILL.md")))[0]!.path).toBe(files.skill);
    expect(() => plan([...edit(files.skill), ...edit(files.skill)])).toThrow(/changed twice/);
    expect(() => plan([{ path: files.skill, edits: [{ oldText: "Use the API.", newText: "x" }] }])).toThrow(/matches more than once/);
    expect(() => plan([{ path: join(root, "gone.md"), edits: [{ oldText: "a", newText: "b" }] }])).toThrow(/does not exist/);
  });

  it("creates new files only inside a user skill directory in scope", () => {
    const { root, files, skillDir, plan } = setup();
    expect(plan([{ path: join(skillDir, "references", "new", "limits.md"), newContent: "x" }])[0]).toMatchObject({ newFile: true, before: null, baseHash: null });
    expect(() => plan([{ path: join(root, "new.md"), newContent: "x" }])).toThrow(/inside a user-authored skill directory/);
    expect(() => plan([{ path: join(skillDir, "..", "other", "SKILL.md"), newContent: "x" }])).toThrow(/inside a user-authored skill directory/);
    expect(() => plan([{ path: join(files.plugin, "..", "extra.md"), newContent: "x" }])).toThrow(/inside a user-authored skill directory/);
    expect(() => plan([{ path: files.ref, newContent: "x" }])).toThrow(/already exists/);
    // A symlinked directory inside the skill that points outside it does not count as inside.
    symlinkSync(root, join(skillDir, "escape"));
    expect(() => plan([{ path: join(skillDir, "escape", "new.md"), newContent: "x" }])).toThrow(/inside a user-authored skill directory/);
  });
});

describe("apply and revert", () => {
  it("writes every file with a backup, and reverts to the exact previous content", () => {
    const { files, skillDir, plan, backups } = setup();
    const before = { skill: readFileSync(files.skill, "utf8"), ref: readFileSync(files.ref, "utf8") };
    const newFile = join(skillDir, "references", "limits.md");
    const changes = plan([
      { path: files.skill, edits: [{ oldText: "Done.", newText: "Done. See references/limits.md." }] },
      { path: files.ref, edits: [{ oldText: "Call it.", newText: "Call it once." }] },
      { path: newFile, newContent: "# Limits\n" },
    ]);
    const base = Object.fromEntries(changes.map((c) => [c.path, c.baseHash]));
    const applied = applyChanges(changes, base, backups);
    expect(readFileSync(files.skill, "utf8")).toContain("See references/limits.md");
    expect(readFileSync(files.ref, "utf8")).toBe("# API\nCall it once.\n");
    expect(readFileSync(newFile, "utf8")).toBe("# Limits\n");
    expect(applied.map((a) => a.backup === null)).toEqual([false, false, true]);
    expect(readFileSync(join(backups, applied[0]!.backup!), "utf8")).toBe(before.skill);

    revertChanges(applied, backups);
    expect(readFileSync(files.skill, "utf8")).toBe(before.skill);
    expect(readFileSync(files.ref, "utf8")).toBe(before.ref);
    expect(existsSync(newFile)).toBe(false);
  });

  it("refuses when a target changed since generation, or a new file appeared", () => {
    const { files, skillDir, plan, backups } = setup();
    const changes = plan([{ path: files.skill, edits: [{ oldText: "Done.", newText: "Finished." }] }]);
    const base = { [files.skill]: changes[0]!.baseHash };
    writeFileSync(files.skill, "# Demo\nchanged\nDone.\n");
    expect(() => applyChanges(changes, base, backups)).toThrow(/changed since the fix was generated/);
    expect(readFileSync(files.skill, "utf8")).toBe("# Demo\nchanged\nDone.\n");

    const newFile = join(skillDir, "new.md");
    const created = plan([{ path: newFile, newContent: "x" }]);
    write(newFile, "someone else");
    expect(() => applyChanges(created, { [newFile]: null }, backups)).toThrow(/now exists/);
    expect(readFileSync(newFile, "utf8")).toBe("someone else");
  });

  it("rolls back the files already written when a later write fails", () => {
    const { files, skillDir, plan, backups } = setup();
    const before = { skill: readFileSync(files.skill, "utf8"), ref: readFileSync(files.ref, "utf8") };
    const newFile = join(skillDir, "new.md");
    const changes = plan([
      { path: files.skill, edits: [{ oldText: "Done.", newText: "Finished." }] },
      { path: newFile, newContent: "x" },
      { path: files.ref, edits: [{ oldText: "Call it.", newText: "Call it once." }] },
    ]);
    const base = Object.fromEntries(changes.map((c) => [c.path, c.baseHash]));
    const failOn = (path: string) => (target: string, content: string) => {
      if (target === path) throw new Error("disk full");
      atomicWrite(target, content);
    };
    expect(() => applyChanges(changes, base, backups, failOn(files.ref))).toThrow(/writing .*api\.md failed \(disk full\); the files already written were restored/);
    expect(readFileSync(files.skill, "utf8")).toBe(before.skill);
    expect(readFileSync(files.ref, "utf8")).toBe(before.ref);
    expect(existsSync(newFile)).toBe(false);
    // No temp files are left beside the targets.
    expect(readdirSync(skillDir).filter((name) => name.includes("tripup-"))).toEqual([]);

    // Revert rolls back the same way, and refuses files changed after apply.
    const applied = applyChanges(changes, base, backups);
    expect(() => revertChanges(applied, backups, failOn(files.ref))).toThrow(/restored/);
    expect(readFileSync(files.skill, "utf8")).toContain("Finished.");
    expect(existsSync(newFile)).toBe(true);
    writeFileSync(files.ref, "edited by hand\n");
    expect(() => revertChanges(applied, backups)).toThrow(/changed since the fix was applied/);
  });
});

describe("fix prompt", () => {
  it("for missing_file, shows the skill files that name a missing path and lists the files the skill has", () => {
    const { db, files, skillDir } = setup();
    writeFileSync(files.skill, "# Demo\nSee references/limits.md for limits.\n");
    const tripup: TripupDetail = {
      key: "k",
      detector: "missing_file",
      scope: { kind: "global" },
      subject: skillDir,
      title: "Skill demo points at files that do not exist",
      document: { id: 1, path: files.skill, relPath: "x", skillName: "demo", readOnly: false },
      sessions: 1,
      findings: 1,
      firstSeen: "2026-12-01",
      lastSeen: "2026-12-01",
      agents: ["claude"],
      applicable: true,
      projects: [],
      explanation: "e",
      evidence: [],
      ruleLoadedIn: [],
      members: [join(skillDir, "references", "limits.md")],
    };
    const context = promptContext(db, tripup);
    expect(context.documents.map((d) => d.path)).toEqual([files.skill]);
    expect(context.skillFiles).toEqual([files.skill, files.ref]);
    expect(fixPrompt(tripup, context, null)).toContain(`Files the skill has now:\n- ${files.skill}\n- ${files.ref}\n`);
  });
});

describe("unified diff", () => {
  it("shows changed lines with context, and new files against /dev/null", () => {
    expect(unifiedDiff("/a.md", "one\ntwo\nthree\n", "one\n2\nthree\n")).toBe("--- a/a.md\n+++ b/a.md\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n");
    expect(unifiedDiff("/n.md", null, "x\n")).toBe("--- /dev/null\n+++ b/n.md\n@@ -0,0 +1,1 @@\n+x\n");
  });
});
