import { vi } from "vitest";
import type { ApiClient, DocumentUsage, FileUsage, FixProposal, Followup, FollowupDetail, PromptPreview, ScopeSummary, Settings, Tripup, TripupDetail } from "@tripup/contracts";

/** Fixtures shaped like the core's real responses. */

export const scopes: ScopeSummary[] = [
  { scope: { kind: "global" }, key: "global", label: "Global skills", root: null, sessions: 2323, tripups: 1, documents: 40 },
  { scope: { kind: "project", projectId: 1 }, key: "project:1", label: "Backbone", root: "/Users/me/Backbone", sessions: 1935, tripups: 1, documents: 12 },
];

export const globalTripup: TripupDetail = {
  key: "g1",
  detector: "read_past_end",
  scope: { kind: "global" },
  subject: "/Users/me/.agents/skills/linear-autopilot/SKILL.md",
  title: "Agents ask for lines past the end of linear-autopilot's 126-line SKILL.md",
  document: { id: 3, path: "/Users/me/.agents/skills/linear-autopilot/SKILL.md", relPath: ".agents/skills/linear-autopilot/SKILL.md", skillName: "linear-autopilot", readOnly: false },
  sessions: 29,
  findings: 31,
  firstSeen: "2026-12-01T10:00:00.000Z",
  lastSeen: "2026-12-17T10:00:00.000Z",
  agents: ["claude", "codex"],
  applicable: true,
  noFixReason: null,
  fileKind: null,
  projects: [
    { projectId: 1, name: "Backbone", sessions: 22, findings: 23 },
    { projectId: 2, name: "appear-automations", sessions: 6, findings: 7 },
  ],
  explanation: "The agent asked for lines past the end of this document.",
  evidence: [
    {
      eventId: 10,
      sessionId: 5,
      agent: "codex",
      projectId: 1,
      ts: "2026-12-16T10:00:00.000Z",
      kind: "read",
      path: "/Users/me/.agents/skills/linear-autopilot/SKILL.md",
      startLine: 139,
      endLine: 154,
      action: "$ sed -n '139,154p' SKILL.md",
      excerpt: "0 lines returned",
    },
  ],
  ruleLoadedIn: [],
  members: [],
  manualOnlyMembers: [],
  fixPerMember: false,
  blames: [],
};

export const readOnlyTripup: TripupDetail = {
  ...globalTripup,
  key: "g2",
  detector: "unused_skill",
  title: "claude plugin notion: 4 skills unused in 2015 sessions over 30 days",
  document: null,
  sessions: 0,
  agents: [],
  applicable: false,
  noFixReason: "read_only",
  projects: [],
  evidence: [],
  members: ["notion-search", "notion-write"],
};

export const summary = (detail: TripupDetail): Tripup => {
  const { explanation: _e, evidence: _v, ruleLoadedIn: _r, members: _m, manualOnlyMembers: _mo, fixPerMember: _f, blames: _b, ...rest } = detail;
  return rest;
};

export const settings: Settings = {
  detect: { provider: null, model: null },
  fix: { provider: "claude", model: null },
  effort: "medium",
  followupWindowDays: 30,
  sources: { claude: true, codex: true, antigravity: true },
};

export const preview: PromptPreview = {
  role: "fix",
  scope: { kind: "global" },
  provider: "claude",
  model: "sonnet",
  local: false,
  prompt: "You are fixing a trip-up…\nEvidence: sed -n '139,154p' SKILL.md",
  shape: "fix-v3",
  acknowledged: false,
};

export function proposal(overrides: Partial<FixProposal> = {}): FixProposal {
  return {
    id: 7,
    tripupKey: "g1",
    detector: "read_past_end",
    scope: { kind: "global" },
    member: null,
    status: "ready",
    error: null,
    kind: "skill_edit",
    summary: "Say how long the file is and where the rest lives.",
    rationale: "Agents guess at line ranges past the end.",
    changes: [
      {
        path: "/Users/me/.agents/skills/linear-autopilot/SKILL.md",
        newFile: false,
        diff: "--- a\n+++ b\n@@ -1,1 +1,2 @@\n # Linear autopilot\n+This file is 126 lines.",
      },
    ],
    applicable: true,
    provider: "claude",
    model: "sonnet",
    escalatedFrom: null,
    rawOutput: null,
    createdAt: "2026-12-18T10:00:00.000Z",
    updatedAt: "2026-12-18T10:00:00.000Z",
    appliedAt: null,
    revertedAt: null,
    ...overrides,
  };
}

export function followup(overrides: Partial<FollowupDetail> = {}): FollowupDetail {
  return {
    proposalId: 7,
    tripupKey: "g1",
    detector: "read_past_end",
    scope: { kind: "global" },
    title: "Pointer to ticket-worker.md in linear-autopilot",
    kind: "doc_edit",
    appliedAt: "2026-12-10T10:00:00.000Z",
    revertedAt: null,
    verdict: "failing",
    counts: { baselineEligible: 12, baselineTripped: 8, eligible: 10, tripped: 6, inScope: 14 },
    baselineRate: 8 / 12,
    pFewer: 0.4,
    pMore: 0.05,
    recurrences: null,
    nextRung: "skill_edit",
    sessions: [
      { sessionId: 1, agent: "claude", startedAt: "2026-12-01T10:00:00.000Z", phase: "baseline", tripped: true },
      { sessionId: 2, agent: "codex", startedAt: "2026-12-02T10:00:00.000Z", phase: "baseline", tripped: false },
      { sessionId: 3, agent: "claude", startedAt: "2026-12-12T10:00:00.000Z", phase: "after", tripped: true },
    ],
    ...overrides,
  };
}

export const followupSummary = (detail: FollowupDetail): Followup => {
  const { sessions: _s, ...rest } = detail;
  return rest;
};

/** An ApiClient whose every call is a vi.fn; the event stream stays open until aborted. */
export function documentUsage(overrides: Partial<DocumentUsage> = {}): DocumentUsage {
  return {
    document: {
      id: 7,
      path: "/Users/me/.claude/skills/pr-board/SKILL.md",
      relPath: ".claude/skills/pr-board/SKILL.md",
      skillName: "pr-board",
      readOnly: false,
      scope: { kind: "global" },
      kind: "skill_file",
    },
    touches: 14,
    reads: 12,
    sessions: 9,
    firstTouched: "2026-12-01T10:00:00.000Z",
    lastTouched: "2026-12-19T10:00:00.000Z",
    byAgent: { claude: 14 },
    sections: [
      { idx: 0, level: 1, title: "PR Board", startLine: 1, endLine: 20 },
      { idx: 1, level: 2, title: "Steps", startLine: 21, endLine: 60 },
    ].map((section) => ({ ...section, reads: 0 })),
    readMapping: { mapped: 0, assumed: 0, changedSince: 12, rangeUnknown: 0 },
    ...overrides,
  };
}

export function fakeClient(overrides: Partial<Record<keyof ApiClient, unknown>> = {}) {
  const client = {
    status: vi.fn(async () => ({
      version: "0.4.0",
      pid: 1,
      startedAt: "2026-12-20T10:00:00.000Z",
      dataDir: "/tmp/tripup",
      sweep: { running: false, progress: null, last: null, lastError: null },
      counts: { sessions: 0, sessionsPending: 0, events: 0, documents: 0, findings: 0, tripups: 0 },
    })),
    events: vi.fn(
      (_onEvent: unknown, signal?: AbortSignal, onOpen?: () => void) =>
        new Promise<void>((resolve) => {
          onOpen?.();
          signal?.addEventListener("abort", () => resolve());
        }),
    ),
    scopes: vi.fn(async () => scopes),
    tripups: vi.fn(async () => [summary(globalTripup)]),
    tripup: vi.fn(async (key: string) => (key === readOnlyTripup.key ? readOnlyTripup : globalTripup)),
    usage: vi.fn(async () => []),
    files: vi.fn(async () => ({ files: [] as FileUsage[], total: 0 })),
    fixPrompt: vi.fn(async () => preview),
    detectPrompt: vi.fn(async (scope: string) => ({ ...preview, role: "detect" as const, scope: { kind: "project" as const, projectId: Number(scope.split(":")[1]) }, prompt: "Classify these messages…", shape: "detect-v1" })),
    detectStatus: vi.fn(async () => ({ provider: null, local: false, waiting: [] as string[] })),
    acknowledge: vi.fn(async () => ({ role: "fix", scope: "global", provider: "claude", acknowledgedAt: "2026-12-20T10:00:00.000Z" })),
    generateFix: vi.fn(async () => proposal({ status: "generating", kind: null, summary: null, rationale: null, changes: [] })),
    fixes: vi.fn(async () => [] as FixProposal[]),
    fix: vi.fn(async () => proposal()),
    applyFix: vi.fn(async () => proposal({ status: "applied", appliedAt: "2026-12-20T10:00:00.000Z" })),
    revertFix: vi.fn(async () => proposal({ status: "reverted" })),
    followups: vi.fn(async () => [] as Followup[]),
    followup: vi.fn(async () => followup()),
    providers: vi.fn(async () => [
      { id: "claude", installed: true, signedIn: true, version: "2.1.352", local: false, detail: null },
      { id: "codex", installed: true, signedIn: false, version: "0.179.0", local: false, detail: "not signed in" },
      { id: "ollama", installed: false, signedIn: false, version: null, local: true, detail: "Ollama is not running" },
    ]),
    models: vi.fn(async () => [{ id: "sonnet", label: "Sonnet (latest)", isDefault: true, local: false }]),
    settings: vi.fn(async () => settings),
    updateSettings: vi.fn(async () => settings),
    ...overrides,
  };
  return client as typeof client & ApiClient;
}
