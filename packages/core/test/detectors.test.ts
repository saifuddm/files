import { describe, expect, it } from "vitest";
import { isUserOnlySkill } from "../src/catalog/markdown.ts";
import { CatalogIndex, type IndexedDocument } from "../src/detect/catalog-index.ts";
import { clusterCorrections, correctionCandidates, correctionsFromOutput, type StoredCorrection } from "../src/detect/corrections.ts";
import { detectSession, type DetectEvent, type DetectSession } from "../src/detect/detectors.ts";
import { UNUSED_SKILL_MIN_SESSIONS, unusedSkillFindings } from "../src/detect/unused-skill.ts";

const HOME = "/Users/me";
const REPO = "/code/app";
const WORKTREE = "/Users/me/.t3/worktrees/app/t3-1";

let nextId = 1;
const doc = (fields: Partial<IndexedDocument> & Pick<IndexedDocument, "path" | "relPath">): IndexedDocument => ({
  id: nextId++,
  scope: "global",
  projectId: null,
  kind: "skill_file",
  skillName: null,
  skillDir: null,
  readOnly: false,
  firstObservedAt: "2026-01-01T00:00:00.000Z",
  userOnly: false,
  ...fields,
});

const demoDir = `${HOME}/.agents/skills/demo`;
const SKILL = doc({ path: `${demoDir}/SKILL.md`, relPath: ".agents/skills/demo/SKILL.md", skillName: "demo", skillDir: demoDir });
const REF = doc({ path: `${demoDir}/references/api.md`, relPath: ".agents/skills/demo/references/api.md", skillName: "demo", skillDir: demoDir });
const AGENTS = doc({ path: `${REPO}/AGENTS.md`, relPath: "AGENTS.md", scope: "project", projectId: 7, kind: "instructions" });
const pluginDir = `${HOME}/.claude/plugins/cache/market/cf/1.0.0/skills/wrangler`;
const PLUGIN = doc({ path: `${pluginDir}/SKILL.md`, relPath: "x", skillName: "wrangler", skillDir: pluginDir, readOnly: true });
const projectSkillDir = `${REPO}/.claude/skills/deploy`;
const PROJECT_SKILL = doc({ path: `${projectSkillDir}/SKILL.md`, relPath: ".claude/skills/deploy/SKILL.md", scope: "project", projectId: 7, skillName: "deploy", skillDir: projectSkillDir });
const index = new CatalogIndex([SKILL, REF, AGENTS, PLUGIN, PROJECT_SKILL], new Map([[7, REPO]]));
const env = { home: HOME, realpath: (path: string) => path };

let eventId = 1000;
function ev(kind: string, fields: Partial<DetectEvent> = {}, data: Record<string, unknown> = {}): DetectEvent {
  const id = eventId++;
  return {
    id,
    sourceFileId: 1,
    kind,
    ts: `2026-12-01T10:00:${String(id % 60).padStart(2, "0")}.000Z`,
    path: null,
    startLine: null,
    endLine: null,
    evidence: null,
    callId: null,
    ...fields,
    data: kind === "read" ? { exact: true, whole: fields.startLine == null, redirected: false, ...data } : data,
  };
}
const read = (path: string, fields: Partial<DetectEvent> = {}, data: Record<string, unknown> = {}) => ev("read", { path, evidence: "ok", ...fields }, data);
const session = (events: DetectEvent[], place: Partial<DetectSession> = {}): DetectSession => ({ id: 1, agent: "claude", projectId: 7, root: WORKTREE, events, ...place });
const fired = (events: DetectEvent[], detector: string, place: Partial<DetectSession> = {}) =>
  detectSession(session(events, place), index, env).findings.filter((f) => f.detector === detector);

describe("read_past_end", () => {
  it("fires on past_end evidence and on an empty ranged read starting past line 1, never on the catalog alone", () => {
    const pastEnd = read(SKILL.path, { startLine: 130, endLine: 149, evidence: "past_end" });
    const empty = read(SKILL.path, { startLine: 2, endLine: 9, evidence: "empty" });
    const findings = fired([pastEnd, empty], "read_past_end");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ subject: SKILL.path, documentId: SKILL.id, scopeProjectId: null, eventIds: [pastEnd.id, empty.id], applicable: true });
    // An empty read from line 1 is an empty file, not a read past the end; an ok read past today's length is not evidence.
    expect(fired([read(SKILL.path, { startLine: 1, endLine: 5, evidence: "empty" }), read(SKILL.path, { startLine: 500, endLine: 510 })], "read_past_end")).toEqual([]);
    expect(fired([read("/elsewhere/notes.md", { startLine: 50, evidence: "past_end" })], "read_past_end")).toEqual([]);
  });

  it("attributes a worktree read to the project document", () => {
    const findings = fired([read(`${WORKTREE}/AGENTS.md`, { startLine: 40, endLine: 60, evidence: "past_end" })], "read_past_end");
    expect(findings[0]).toMatchObject({ documentId: AGENTS.id, scopeProjectId: 7, subject: AGENTS.path });
    expect(fired([read(`${WORKTREE}/AGENTS.md`, { startLine: 40, evidence: "past_end" })], "read_past_end", { projectId: null, root: null })).toEqual([]);
  });
});

describe("missing_file", () => {
  it("fires once per skill for missing files inside it, listing them", () => {
    const a = read(`${demoDir}/references/gone.md`, { evidence: "missing" });
    const b = read(`${demoDir}/old.md`, { evidence: "missing" });
    const findings = fired([a, b, a], "missing_file");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ subject: demoDir, documentId: SKILL.id, data: { members: [`${demoDir}/old.md`, `${demoDir}/references/gone.md`] } });
  });

  it("uses project-relative members for project skills read in a worktree, and ignores paths outside skills or present in the catalog", () => {
    const findings = fired([read(`${WORKTREE}/.claude/skills/deploy/steps.md`, { evidence: "missing" })], "missing_file");
    expect(findings[0]).toMatchObject({ subject: ".claude/skills/deploy", scopeProjectId: 7, data: { members: [".claude/skills/deploy/steps.md"] } });
    expect(fired([read(`${REPO}/src/missing.ts`, { evidence: "missing" }), read(REF.path, { evidence: "missing" })], "missing_file")).toEqual([]);
    // Only the tool result decides: an error that is not "missing" does not fire.
    expect(fired([read(`${demoDir}/x.md`, { evidence: "error" })], "missing_file")).toEqual([]);
  });
});

describe("reread_loop", () => {
  const ranged = (fields: Partial<DetectEvent> = {}, data: Record<string, unknown> = {}) => read(SKILL.path, { startLine: 1, endLine: 40, ...fields }, data);

  it("fires at the third read of the same range with nothing in between, and adds later reads", () => {
    const reads = [ranged(), ranged(), ranged(), ranged()];
    const findings = fired(reads, "reread_loop");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.eventIds).toEqual(reads.map((r) => r.id));
    expect(fired([ranged(), ranged()], "reread_loop")).toEqual([]);
  });

  it("resets on a user message, a compaction, or an edit of the file, not on an edit of another file", () => {
    for (const reset of [ev("user_message", {}, { text: "go on" }), ev("compaction"), ev("edit", { path: SKILL.path })]) {
      expect(fired([ranged(), ranged(), reset, ranged()], "reread_loop")).toEqual([]);
    }
    expect(fired([ranged(), ranged(), ev("edit", { path: REF.path }), ranged()], "reread_loop")).toHaveLength(1);
  });

  it("needs the same range, one transcript, exact reads that the agent saw and that succeeded", () => {
    expect(fired([ranged(), ranged(), ranged({ endLine: 41 })], "reread_loop")).toEqual([]);
    expect(fired([ranged(), ranged(), ranged({ sourceFileId: 2 })], "reread_loop")).toEqual([]);
    expect(fired([ranged(), ranged(), ranged({}, { exact: false })], "reread_loop")).toEqual([]);
    expect(fired([ranged(), ranged(), ranged({}, { redirected: true, rangeShared: true })], "reread_loop")).toEqual([]);
    expect(fired([ranged(), ranged(), ranged({}, { rangeShared: true })], "reread_loop")).toEqual([]);
    expect(fired([ranged(), ranged(), ranged({ evidence: "error" })], "reread_loop")).toEqual([]);
    // Whole reads of the same document are one range.
    expect(fired([read(SKILL.path), read(SKILL.path), read(SKILL.path)], "reread_loop")).toHaveLength(1);
  });
});

describe("touches", () => {
  it("attributes reads, skill loads by name, and commands that name a skill path", () => {
    const events = [
      read(`${WORKTREE}/AGENTS.md`),
      ev("skill_load", {}, { name: "demo", via: "Skill" }),
      ev("skill_load", {}, { name: "cf:wrangler", via: "Skill" }),
      ev("exec", {}, { command: "ls ~/.agents/skills/demo/references", cwd: REPO }),
      ev("exec", {}, { command: "cat .claude/skills/deploy/SKILL.md | head", cwd: WORKTREE }),
      ev("search", { path: demoDir }),
    ];
    const touched = detectSession(session(events), index, env).touches.map((t) => [t.eventId, t.documentId, t.direct]);
    // Direct: the event is about the document itself (its path, or a load of its skill). Commands and
    // other paths in the skill only touch the skill.
    expect(touched).toEqual([
      [events[0]!.id, AGENTS.id, true],
      [events[1]!.id, SKILL.id, true],
      [events[2]!.id, PLUGIN.id, true],
      [events[3]!.id, SKILL.id, false],
      [events[4]!.id, PROJECT_SKILL.id, false],
      [events[5]!.id, SKILL.id, false],
    ]);
  });

  it("counts one touch per tool call and document, keeping the call's read; edits touch", () => {
    const exec = ev("exec", { callId: "call_1" }, { command: "grep -n x .claude/skills/deploy/SKILL.md && cat .claude/skills/deploy/SKILL.md", cwd: WORKTREE });
    const search = ev("search", { callId: "call_1", path: `${WORKTREE}/.claude/skills/deploy/SKILL.md` });
    const readIt = read(`${WORKTREE}/.claude/skills/deploy/SKILL.md`, { callId: "call_1" });
    const again = read(`${WORKTREE}/.claude/skills/deploy/SKILL.md`, { callId: "call_2" });
    const edit = ev("edit", { callId: "call_3", path: `${WORKTREE}/AGENTS.md` });
    const touched = detectSession(session([exec, search, readIt, again, edit]), index, env).touches;
    expect(touched).toEqual([
      { eventId: readIt.id, documentId: PROJECT_SKILL.id, direct: true },
      { eventId: again.id, documentId: PROJECT_SKILL.id, direct: true },
      { eventId: edit.id, documentId: AGENTS.id, direct: true },
    ]);
  });

  it("credits a read of a missing file in a skill to the skill, not as a read of its SKILL.md", () => {
    const missing = { ...read(`${demoDir}/references/gone.md`), evidence: "missing" as const };
    expect(detectSession(session([missing]), index, env).touches).toEqual([{ eventId: missing.id, documentId: SKILL.id, direct: false }]);
  });
});

describe("unused_skill", () => {
  const windowStart = "2026-11-20T00:00:00.000Z";
  const input = (overrides: Partial<Parameters<typeof unusedSkillFindings>[1]> = {}) => ({
    windowStart,
    windowEnd: "2026-12-20T00:00:00.000Z",
    sessionsInScope: () => UNUSED_SKILL_MIN_SESSIONS,
    touchedDocumentIds: new Set<number>(),
    installedAt: () => "2026-10-01T00:00:00.000Z",
    ...overrides,
  });

  it("fires for untouched user skills installed for the whole window with 20+ sessions in scope, one roll-up per scope", () => {
    const findings = unusedSkillFindings(index, input());
    expect(findings.filter((f) => f.applicable).map((f) => [f.subject, f.scopeProjectId, f.title, f.data])).toEqual([
      ["unused-skills", null, "Skill demo unused in 20 sessions over 30 days", { members: [demoDir], skills: [{ member: demoDir, name: "demo", documentId: SKILL.id, userOnly: false }], sessions: 20 }],
      [
        "unused-skills",
        7,
        "Skill deploy unused in 20 sessions over 30 days",
        { members: [".claude/skills/deploy"], skills: [{ member: ".claude/skills/deploy", name: "deploy", documentId: PROJECT_SKILL.id, userOnly: false }], sessions: 20 },
      ],
    ]);
    // Plugins roll up into one non-applicable finding per source.
    expect(findings.filter((f) => !f.applicable)).toEqual([expect.objectContaining({ subject: "plugin:claude plugin market/cf", data: { members: ["wrangler"], sessions: 20 } })]);
  });

  it("does not fire with 19 sessions, a skill installed during the window, or a touch of any file of the skill", () => {
    expect(unusedSkillFindings(index, input({ sessionsInScope: () => UNUSED_SKILL_MIN_SESSIONS - 1 }))).toEqual([]);
    expect(unusedSkillFindings(index, input({ installedAt: () => "2026-11-20T00:00:00.001Z" }))).toEqual([]);
    // Installed exactly at the window start counts as installed for the whole window.
    expect(unusedSkillFindings(index, input({ installedAt: () => windowStart }))).toHaveLength(3);
    const touched = unusedSkillFindings(index, input({ touchedDocumentIds: new Set([REF.id]) }));
    expect(touched.flatMap((f) => (f.data as { members: string[] }).members)).not.toContain(demoDir);
  });
});

describe("unused_skill and manual-only skills", () => {
  const input = {
    windowStart: "2026-11-20T00:00:00.000Z",
    windowEnd: "2026-12-20T00:00:00.000Z",
    sessionsInScope: () => UNUSED_SKILL_MIN_SESSIONS,
    touchedDocumentIds: new Set<number>(),
    installedAt: () => "2026-10-01T00:00:00.000Z",
  };
  const skillAt = (name: string, userOnly: boolean) =>
    doc({ path: `${REPO}/.agents/skills/${name}/SKILL.md`, relPath: `.agents/skills/${name}/SKILL.md`, scope: "project", projectId: 7, skillName: name, skillDir: `${REPO}/.agents/skills/${name}`, userOnly });
  const rollup = (docs: IndexedDocument[]) => unusedSkillFindings(new CatalogIndex(docs, new Map([[7, REPO]])), input)[0]!;

  it("keeps manual-only skills in the roll-up, marked, and counts them in the title", () => {
    const finding = rollup([skillAt("deploy", false), skillAt("release", true), skillAt("ship", true)]);
    expect(finding.title).toBe("3 skills unused in 20 sessions over 30 days (2 manual-only)");
    expect(finding.applicable).toBe(true);
    expect((finding.data as { skills: Array<{ name: string; userOnly: boolean }> }).skills.map((s) => [s.name, s.userOnly])).toEqual([
      ["deploy", false],
      ["release", true],
      ["ship", true],
    ]);
  });

  it("has nothing to fix when every member is manual-only", () => {
    const finding = rollup([skillAt("release", true), skillAt("ship", true)]);
    expect(finding).toMatchObject({ applicable: false, title: "2 skills unused in 20 sessions over 30 days (2 manual-only)" });
    expect(rollup([skillAt("release", true)])).toMatchObject({ applicable: false, title: "Skill release unused in 20 sessions over 30 days (manual-only)" });
    expect(rollup([skillAt("deploy", false)])).toMatchObject({ applicable: true, title: "Skill deploy unused in 20 sessions over 30 days" });
  });
});

describe("isUserOnlySkill", () => {
  it("reads disable-model-invocation from the front matter only", () => {
    const fm = (line: string, body = "") => `---\nname: x\n${line}\ndescription: y\n---\n# X\n${body}`;
    for (const value of ["true", "True", "yes", "on", '"true"', "'yes'", "true  # for user-only"]) expect(isUserOnlySkill(fm(`disable-model-invocation: ${value}`)), value).toBe(true);
    for (const value of ["false", "no", '"false"', ""]) expect(isUserOnlySkill(fm(`disable-model-invocation: ${value}`)), value).toBe(false);
    // Absent, indented (not a top-level key), or only in the body.
    expect(isUserOnlySkill(fm(""))).toBe(false);
    expect(isUserOnlySkill(fm("  disable-model-invocation: true"))).toBe(false);
    expect(isUserOnlySkill("# X\ndisable-model-invocation: true\n")).toBe(false);
    expect(isUserOnlySkill(fm("", "disable-model-invocation: true"))).toBe(false);
  });
});

describe("repeated_correction", () => {
  it("sends only messages that read like corrections, with the actions before them", () => {
    const events = [
      ev("exec", {}, { command: "npm install" }),
      { ...ev("user_message", {}, { text: "no, we use pnpm here" }), dedupeKey: "claude:u1" },
      { ...ev("user_message", {}, { text: "add a dark mode toggle" }), dedupeKey: "claude:u2" },
    ];
    const candidates = correctionCandidates(events.map((e) => ({ dedupeKey: null, ...e })));
    expect(candidates).toEqual([{ key: "claude:u1", text: "no, we use pnpm here", actions: ["ran: npm install"] }]);
    const output = { corrections: [{ messageId: "m1", rule: "Use pnpm, not npm.", appliesTo: { tool: "shell", pattern: "npm install" } }, { messageId: "m9", rule: "x", appliesTo: { tool: null, pattern: null } }] };
    expect(correctionsFromOutput(output, candidates)).toEqual([{ messageKey: "claude:u1", rule: "Use pnpm, not npm.", tool: "shell", pattern: "npm install" }]);
  });

  it("clusters rules by wording across sessions and needs two sessions; the oldest rule names the cluster", () => {
    const c = (sessionId: number, ts: string, rule: string, eventId = sessionId * 10): StoredCorrection => ({ sessionId, scopeProjectId: 7, eventId, ts, rule });
    const { findings } = clusterCorrections([
      c(2, "2026-12-02", "Always use pnpm instead of npm in this repo."),
      c(1, "2026-12-01", "Use pnpm, not npm."),
      c(1, "2026-12-01T01", "Use pnpm, not npm!", 11),
      c(3, "2026-12-03", "Run the tests before pushing."),
    ]);
    expect(findings.map((f) => [f.sessionId, f.subject, f.eventIds])).toEqual([
      [1, "Use pnpm, not npm.", [10, 11]],
      [2, "Use pnpm, not npm.", [20]],
    ]);
    expect(clusterCorrections([c(1, "2026-12-01", "Use pnpm."), c(1, "2026-12-02", "Use pnpm.", 12)]).findings).toEqual([]);
  });

  it("keeps opposite rules apart: the stopwords drop the negation, polarity does not", () => {
    const c = (sessionId: number, rule: string): StoredCorrection => ({ sessionId, scopeProjectId: 7, eventId: sessionId * 10, ts: `2026-12-0${sessionId}`, rule });
    const { findings, created } = clusterCorrections([c(1, "Use npm to install packages."), c(2, "Don't use npm to install packages.")]);
    expect(findings).toEqual([]);
    expect(created.map((cluster) => [cluster.rule, cluster.negated])).toEqual([
      ["Use npm to install packages.", false],
      ["Don't use npm to install packages.", true],
    ]);
  });

  it("keeps a cluster's key when an older session is classified after newer ones", () => {
    const c = (sessionId: number, ts: string, rule: string): StoredCorrection => ({ sessionId, scopeProjectId: 7, eventId: sessionId * 10, ts, rule });
    // Classification runs newest first: the 12-03 and 12-02 sessions are clustered first.
    const first = clusterCorrections([c(3, "2026-12-03", "Always use pnpm instead of npm."), c(2, "2026-12-02", "Use pnpm instead of npm here.")]);
    expect(first.findings.map((f) => f.subject)).toEqual(["Use pnpm instead of npm here.", "Use pnpm instead of npm here."]);
    const stored = first.created.map((cluster, i) => ({ ...cluster, id: i + 1 }));
    // Then the older 12-01 session arrives with its own wording; the stored cluster keeps its subject.
    const second = clusterCorrections([c(3, "2026-12-03", "Always use pnpm instead of npm."), c(2, "2026-12-02", "Use pnpm instead of npm here."), c(1, "2026-12-01", "Use pnpm, not npm.")], stored);
    expect(new Set(second.findings.map((f) => f.subject))).toEqual(new Set(["Use pnpm instead of npm here."]));
    expect(second.findings).toHaveLength(3);
    expect(second.created).toEqual([]);
  });
});
