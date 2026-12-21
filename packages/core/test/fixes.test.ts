import { existsSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FixProposalOutput, TripupDetail } from "@tripup/contracts";
import { openDatabase } from "../src/db/open.ts";
import { applyChanges, FixWriteFailed, plannedFiles, putFile, revertChanges, type AppliedFile, type WriteFile } from "../src/fixes/apply.ts";
import { unifiedDiff } from "../src/fixes/diff.ts";
import { fixPrompt, promptContext } from "../src/fixes/prompt.ts";
import { FixService } from "../src/fixes/service.ts";
import { applyEdits, normalizeProviderOutput, planChanges, sha256, type PlannedChange } from "../src/fixes/targets.ts";
import { SettingsStore } from "../src/settings.ts";
import { fakeProviders, tempDir, write } from "./helpers.ts";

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
    expect(plan(edit(files.skill))[0]).toMatchObject({ path: files.skill, newFile: false, baseHash: sha256(readFileSync(files.skill)) });
    expect(() => plan(edit(files.outside))).toThrow(/not a file a fix may change/);
    expect(() => plan(edit(files.plugin))).toThrow(/read-only/);
    expect(() => plan(edit("references/api.md"))).toThrow(/must be absolute/);
    // `..` segments and symlinks resolve before the check.
    expect(() => plan(edit(join(skillDir, "..", "..", "..", "notes.md")))).toThrow(/not a file a fix may change/);
    symlinkSync(files.outside, join(skillDir, "link.md"));
    expect(() => plan(edit(join(skillDir, "link.md")))).toThrow(/not a file a fix may change/);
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

/** Plans changes, then applies them the way the fix service does (backup names chosen up front). */
function applyPlanned(changes: PlannedChange[], backups: string, write?: WriteFile): AppliedFile[] {
  const files = plannedFiles(changes);
  applyChanges(changes, files, backups, write);
  return files;
}

/** A write seam that runs `before` ahead of the real write of `path`. */
const beforeWriting = (path: string, before: () => void): WriteFile => (target, bytes, mode) => {
  if (target === path) before();
  putFile(target, bytes, mode);
};

describe("apply and revert", () => {
  it("writes every file with a verified backup, and reverts to the exact previous bytes", () => {
    const { files, skillDir, plan, backups } = setup();
    const before = { skill: readFileSync(files.skill), ref: readFileSync(files.ref) };
    const newFile = join(skillDir, "references", "limits.md");
    const changes = plan([
      { path: files.skill, edits: [{ oldText: "Done.", newText: "Done. See references/limits.md." }] },
      { path: files.ref, edits: [{ oldText: "Call it.", newText: "Call it once." }] },
      { path: newFile, newContent: "# Limits\n" },
    ]);
    const applied = applyPlanned(changes, backups);
    expect(readFileSync(files.skill, "utf8")).toContain("See references/limits.md");
    expect(readFileSync(files.ref, "utf8")).toBe("# API\nCall it once.\n");
    expect(readFileSync(newFile, "utf8")).toBe("# Limits\n");
    expect(applied.map((a) => a.backup === null)).toEqual([false, false, true]);
    expect(readFileSync(join(backups, applied[0]!.backup!))).toEqual(before.skill);

    revertChanges(applied, backups);
    expect(readFileSync(files.skill)).toEqual(before.skill);
    expect(readFileSync(files.ref)).toEqual(before.ref);
    expect(existsSync(newFile)).toBe(false);
  });

  it("treats content as bytes: keeps a BOM and every other byte, and refuses files that are not UTF-8", () => {
    const { files, plan, backups } = setup();
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    writeFileSync(files.skill, Buffer.concat([bom, Buffer.from("# Demo\r\nnaïve 😀\r\nDone.\r\n")]));
    const [change] = plan([{ path: files.skill, edits: [{ oldText: "Done.", newText: "Finished." }] }]);
    expect(change!.baseHash).toBe(sha256(readFileSync(files.skill)));
    applyPlanned([change!], backups);
    expect(readFileSync(files.skill)).toEqual(Buffer.concat([bom, Buffer.from("# Demo\r\nnaïve 😀\r\nFinished.\r\n")]));

    // Latin-1 bytes would be decoded lossily (U+FFFD) and written back corrupted.
    const latin1 = Buffer.from([0x23, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a, 0x44, 0x6f, 0x6e, 0x65, 0x2e, 0x0a]);
    writeFileSync(files.ref, latin1);
    expect(() => plan([{ path: files.ref, edits: [{ oldText: "Done.", newText: "x" }] }])).toThrow(/not valid UTF-8/);
    expect(readFileSync(files.ref)).toEqual(latin1);
  });

  it("refuses when a target changed since generation, or a new file appeared", () => {
    const { files, skillDir, plan, backups } = setup();
    const changes = plan([{ path: files.skill, edits: [{ oldText: "Done.", newText: "Finished." }] }]);
    writeFileSync(files.skill, "# Demo\nchanged\nDone.\n");
    expect(() => applyPlanned(changes, backups)).toThrow(/changed on disk/);
    expect(readFileSync(files.skill, "utf8")).toBe("# Demo\nchanged\nDone.\n");

    const newFile = join(skillDir, "new.md");
    const created = plan([{ path: newFile, newContent: "x" }]);
    write(newFile, "someone else");
    expect(() => applyPlanned(created, backups)).toThrow(/now exists/);
    expect(readFileSync(newFile, "utf8")).toBe("someone else");
  });

  it("creates new files exclusively: a file that appears right before the write is never overwritten", () => {
    const { files, skillDir, plan, backups } = setup();
    const before = readFileSync(files.skill, "utf8");
    const newFile = join(skillDir, "new.md");
    const changes = plan([
      { path: files.skill, edits: [{ oldText: "Done.", newText: "Finished." }] },
      { path: newFile, newContent: "ours" },
    ]);
    const race = beforeWriting(newFile, () => writeFileSync(newFile, "theirs"));
    expect(() => applyPlanned(changes, backups, race)).toThrow(/the files already written were restored/);
    expect(readFileSync(newFile, "utf8")).toBe("theirs");
    expect(readFileSync(files.skill, "utf8")).toBe(before);
  });

  it("checks each file again right before its write, not only before the first", () => {
    const { files, plan, backups } = setup();
    const before = readFileSync(files.skill, "utf8");
    const changes = plan([
      { path: files.skill, edits: [{ oldText: "Done.", newText: "Finished." }] },
      { path: files.ref, edits: [{ oldText: "Call it.", newText: "Call it once." }] },
    ]);
    // Someone edits api.md while SKILL.md is being written.
    const edit = beforeWriting(files.skill, () => writeFileSync(files.ref, "# API\nCall it.\nedited\n"));
    expect(() => applyPlanned(changes, backups, edit)).toThrow(/api\.md: changed on disk/);
    expect(readFileSync(files.ref, "utf8")).toBe("# API\nCall it.\nedited\n");
    expect(readFileSync(files.skill, "utf8")).toBe(before);
  });

  it("pins targets to their realpath: a symlink swapped into the path is not written through", () => {
    const { root, files, skillDir, plan, backups } = setup();
    const changes = plan([{ path: files.ref, edits: [{ oldText: "Call it.", newText: "Call it once." }] }]);
    // The references dir is replaced by a symlink to a directory outside the skill holding the same bytes.
    const outside = join(root, "elsewhere");
    write(join(outside, "api.md"), readFileSync(files.ref, "utf8"));
    renameSync(join(skillDir, "references"), join(root, "moved-references"));
    symlinkSync(outside, join(skillDir, "references"));
    expect(() => applyPlanned(changes, backups)).toThrow(/no longer resolves to the same file/);
    expect(readFileSync(join(outside, "api.md"), "utf8")).toBe("# API\nCall it.\n");
  });

  it("rolls back the files already written when a later write fails, and reports a file edited since instead of overwriting it", () => {
    const { files, skillDir, plan, backups } = setup();
    const before = { skill: readFileSync(files.skill, "utf8"), ref: readFileSync(files.ref, "utf8") };
    const newFile = join(skillDir, "new.md");
    const changes = plan([
      { path: files.skill, edits: [{ oldText: "Done.", newText: "Finished." }] },
      { path: newFile, newContent: "x" },
      { path: files.ref, edits: [{ oldText: "Call it.", newText: "Call it once." }] },
    ]);
    const diskFull = beforeWriting(files.ref, () => {
      throw new Error("disk full");
    });
    expect(() => applyPlanned(changes, backups, diskFull)).toThrow(/writing .*api\.md failed \(disk full\); the files already written were restored/);
    expect(readFileSync(files.skill, "utf8")).toBe(before.skill);
    expect(readFileSync(files.ref, "utf8")).toBe(before.ref);
    expect(existsSync(newFile)).toBe(false);
    // No temp files are left beside the targets.
    expect(readdirSync(skillDir).filter((name) => name.includes("tripup-"))).toEqual([]);

    // The user edits SKILL.md after Tripup wrote it, then a later write fails: the edit is kept and reported.
    const userEdit = beforeWriting(files.ref, () => {
      writeFileSync(files.skill, "the user's edit\n");
      throw new Error("disk full");
    });
    let error: unknown;
    try {
      applyPlanned(changes, backups, userEdit);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(FixWriteFailed);
    expect((error as FixWriteFailed).unrestored).toEqual([files.skill]);
    expect((error as Error).message).toMatch(/NOT restored .*SKILL\.md/);
    expect(readFileSync(files.skill, "utf8")).toBe("the user's edit\n");
    expect(existsSync(newFile)).toBe(false);
  });

  it("reverts only what apply wrote, from a verified backup, and rolls a failed revert forward again", () => {
    const { files, skillDir, plan, backups } = setup();
    const newFile = join(skillDir, "new.md");
    const changes = plan([
      { path: files.skill, edits: [{ oldText: "Done.", newText: "Finished." }] },
      { path: newFile, newContent: "x" },
      { path: files.ref, edits: [{ oldText: "Call it.", newText: "Call it once." }] },
    ]);
    const applied = applyPlanned(changes, backups);
    const failOnRef = beforeWriting(files.ref, () => {
      throw new Error("disk full");
    });
    expect(() => revertChanges(applied, backups, failOnRef)).toThrow(/restored/);
    expect(readFileSync(files.skill, "utf8")).toContain("Finished.");
    expect(existsSync(newFile)).toBe(true);

    writeFileSync(files.ref, "edited by hand\n");
    expect(() => revertChanges(applied, backups)).toThrow(/changed since the fix was applied/);
    writeFileSync(files.ref, "# API\nCall it once.\n");

    // A damaged backup is never restored.
    const backup = join(backups, applied[0]!.backup!);
    const good = readFileSync(backup);
    writeFileSync(backup, "damaged");
    expect(() => revertChanges(applied, backups)).toThrow(/backup is missing or damaged/);
    expect(readFileSync(files.skill, "utf8")).toContain("Finished.");
    writeFileSync(backup, good);
    revertChanges(applied, backups);
    expect(readFileSync(files.skill, "utf8")).toContain("Done.");
  });
});

/** A FixService over the setup catalog with one ready proposal changing SKILL.md and api.md. */
function serviceSetup() {
  const ctx = setup();
  const dataDir = tempDir();
  const output: FixProposalOutput = {
    kind: "skill_edit",
    summary: "s",
    rationale: "r",
    changes: [
      { path: ctx.files.skill, edits: [{ oldText: "Done.", newText: "Finished." }] },
      { path: ctx.files.ref, edits: [{ oldText: "Call it.", newText: "Call it once." }] },
    ],
  };
  const base = Object.fromEntries(ctx.plan(output.changes).map((c) => [c.path, c.baseHash]));
  const { id } = ctx.db
    .prepare(
      `INSERT INTO fix_proposals (tripup_key, detector, scope_project_id, subject, status, provider, kind, changes, base_hashes, prompt, created_at, updated_at)
       VALUES ('k', 'missing_file', NULL, 's', 'ready', 'claude', 'skill_edit', ?, ?, 'p', '2026-12-01', '2026-12-01') RETURNING id`,
    )
    .get(JSON.stringify(output), JSON.stringify(base)) as { id: number };
  const service = (write?: WriteFile) =>
    new FixService({ db: ctx.db, dataDir, settings: new SettingsStore(ctx.db, fakeProviders()), emit: () => {}, filesChanged: () => {}, ...(write ? { write } : {}) });
  const journal = () => ctx.db.prepare("SELECT action, state, error, unrestored FROM fix_journal ORDER BY id").all();
  return { ...ctx, id, service, journal, dataDir };
}

describe("fix journal", () => {
  it("journals before writing, so an apply whose record failed to commit is recorded at the next start", () => {
    const { db, files, id, service, journal } = serviceSetup();
    db.exec("PRAGMA busy_timeout = 50");
    // Another connection takes the write lock after the files are written: the apply's record cannot commit.
    const other = openDatabase(db.location()!);
    const holdLock: WriteFile = (path, bytes, mode) => {
      putFile(path, bytes, mode);
      if (path === files.ref) other.exec("BEGIN IMMEDIATE");
    };
    expect(() => service(holdLock).apply(id)).toThrow(/locked|busy/);
    expect(readFileSync(files.skill, "utf8")).toContain("Finished.");
    expect(journal()).toEqual([{ action: "apply", state: "pending", error: null, unrestored: null }]);
    other.exec("ROLLBACK");
    other.close();

    service().reconcile();
    expect(db.prepare("SELECT status FROM fix_proposals WHERE id = ?").get(id)).toEqual({ status: "applied" });
    expect(db.prepare("SELECT count(*) AS n FROM applies WHERE proposal_id = ?").get(id)).toEqual({ n: 1 });
    expect(journal()).toMatchObject([{ action: "apply", state: "done" }]);
  });

  it("undoes an apply interrupted part way at the next start, and reports a file edited since", () => {
    const { db, files, id, service, journal } = serviceSetup();
    const before = readFileSync(files.skill, "utf8");
    service().apply(id);
    // As if the core stopped after writing SKILL.md only, and the user then edited api.md... by hand.
    db.exec("UPDATE fix_journal SET state = 'pending', apply_id = NULL; DELETE FROM fix_versions; DELETE FROM applies; UPDATE fix_proposals SET status = 'ready'");
    writeFileSync(files.ref, "edited by hand\n");
    service().reconcile();
    expect(readFileSync(files.skill, "utf8")).toBe(before);
    expect(readFileSync(files.ref, "utf8")).toBe("edited by hand\n");
    expect(journal()).toEqual([{ action: "apply", state: "failed", error: expect.stringMatching(/NOT restored.*api\.md/), unrestored: JSON.stringify([files.ref]) }]);
    expect(db.prepare("SELECT status, error FROM fix_proposals WHERE id = ?").get(id)).toEqual({ status: "ready", error: expect.stringMatching(/interrupted.*NOT restored/) });
  });

  it("finishes an interrupted revert at the next start", () => {
    const { db, files, id, service, journal } = serviceSetup();
    const before = readFileSync(files.skill, "utf8");
    service().apply(id);
    // The revert wrote SKILL.md back, then the core stopped.
    const apply = db.prepare("SELECT id, files FROM applies").get() as { id: number; files: string };
    db.prepare("INSERT INTO fix_journal (proposal_id, action, apply_id, state, files, started_at) VALUES (?, 'revert', ?, 'pending', ?, '2026-12-01')").run(id, apply.id, apply.files);
    writeFileSync(files.skill, before);
    service().reconcile();
    expect(readFileSync(files.ref, "utf8")).toBe("# API\nCall it.\n");
    expect(db.prepare("SELECT status FROM fix_proposals WHERE id = ?").get(id)).toEqual({ status: "reverted" });
    expect(journal()).toMatchObject([{ action: "apply", state: "done" }, { action: "revert", state: "done" }]);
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
      title: "Agents read files in skill demo that do not exist",
      document: { id: 1, path: files.skill, relPath: "x", skillName: "demo", readOnly: false },
      sessions: 1,
      findings: 1,
      firstSeen: "2026-12-01",
      lastSeen: "2026-12-01",
      agents: ["claude"],
      applicable: true,
      noFixReason: null,
      projects: [],
      explanation: "e",
      evidence: [],
      ruleLoadedIn: [],
      members: [join(skillDir, "references", "limits.md")],
      manualOnlyMembers: [],
      fixPerMember: false,
      fileKind: null,
      blames: [],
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
