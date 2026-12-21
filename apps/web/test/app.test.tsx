import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ApiError, type TripupDetail } from "@tripup/contracts";
import { App } from "../src/App.tsx";
import type { CoreState, DesktopBridge } from "../src/bridge.ts";
import { Root } from "../src/Root.tsx";
import { documentUsage, fakeClient, followup, followupSummary, globalTripup, preview, proposal, readOnlyTripup, scopes, summary } from "./fake-client.ts";

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const renderApp = (client = fakeClient()) => {
  render(<App client={client} />);
  return client;
};
const openSection = async (name: string) => userEvent.click(await screen.findByRole("button", { name: new RegExp(`^${name}`) }));
/** The rows of a list pane, by the list's label. */
const rows = async (list: string) => within(await screen.findByRole("radiogroup", { name: list })).getAllByRole("radio");

describe("core connection", () => {
  it("shows that the core is starting, then its failure with a restart", async () => {
    let push: (state: CoreState) => void = () => {};
    const bridge: DesktopBridge = {
      coreState: async () => ({ state: "starting" }),
      onCoreState: (listener) => {
        push = listener;
        return () => {};
      },
      restartCore: vi.fn(async () => {}),
    };
    render(<Root bridge={bridge} />);
    expect(await screen.findByText("Starting Tripup…")).toBeTruthy();
    push({ state: "failed", message: "another Tripup core is running (pid 42)" });
    expect(await screen.findByText(/another Tripup core is running/)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(bridge.restartCore).toHaveBeenCalled();
  });

  it("explains how to connect when a browser has no connection", () => {
    render(<Root bridge={undefined} hash="" />);
    expect(screen.getByRole("alert").textContent).toMatch(/#core=/);
  });
});

describe("trip-ups", () => {
  it("lists trip-ups and shows the detail with the per-project breakdown and evidence", async () => {
    renderApp();
    expect(await screen.findByRole("radio", { name: /past the end of linear-autopilot/ })).toBeTruthy();
    expect(await screen.findByText("Where it happens")).toBeTruthy();
    expect(screen.getByText("appear-automations")).toBeTruthy();
    expect(screen.getByText("$ sed -n '139,154p' SKILL.md")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Scope" }).textContent).toContain("All projects and global skills");
  });

  it("says so when a scope has no trip-ups", async () => {
    renderApp(fakeClient({ tripups: vi.fn(async () => []) }));
    expect(await screen.findByText(/No trip-ups in All projects and global skills/)).toBeTruthy();
  });

  it("says it is still reading sessions on first launch instead of 'no trip-ups'", async () => {
    const idle = await fakeClient().status();
    const scanning = { ...idle, sweep: { running: true, progress: { done: 120, total: 2706 }, last: null, lastError: null } };
    renderApp(fakeClient({ tripups: vi.fn(async () => []), status: vi.fn(async () => scanning) }));
    expect(await screen.findByText(/Reading your sessions \(120 of 2,706 files\)/)).toBeTruthy();
    expect(screen.queryByText(/No trip-ups in/)).toBeNull();
    // The empty detail pane says what stays on this Mac, when a provider gets data, and how to pause.
    expect(await screen.findByRole("heading", { name: "What Tripup reads, and what stays on this Mac" })).toBeTruthy();
    expect(screen.getByText(/Finding corrections/).parentElement!.textContent).toContain("is off, so none of your messages are sent");
    expect(screen.getByRole("button", { name: "Session sources and providers" })).toBeTruthy();
  });

  it("says it is looking for trip-ups once every file is read but the sweep is still detecting", async () => {
    const idle = await fakeClient().status();
    const detecting = { ...idle, sweep: { running: true, progress: { done: 2706, total: 2706 }, last: null, lastError: null } };
    renderApp(fakeClient({ tripups: vi.fn(async () => []), status: vi.fn(async () => detecting) }));
    expect(await screen.findByText(/Looking for trip-ups in what was read/)).toBeTruthy();
    expect(screen.getByText("Looking for trip-ups…")).toBeTruthy();
    expect(screen.queryByText(/2,706 of 2,706/)).toBeNull();
  });

  it("shows a loading state, then an error with a retry", async () => {
    let fail = true;
    const tripups = vi.fn(async () => {
      if (fail) throw new ApiError("core_unavailable", "cannot reach the Tripup core: connection refused", 0);
      return [summary(globalTripup)];
    });
    renderApp(fakeClient({ tripups }));
    expect(screen.getByText("Loading trip-ups…")).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toMatch(/cannot reach the Tripup core/);
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("radio", { name: /past the end/ })).toBeTruthy();
  });

  it("shows the exact prompt before the first send and acknowledges what was shown", async () => {
    const client = renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Generate fix" }));
    const prompt = await screen.findByLabelText("Prompt");
    expect(prompt.textContent).toContain("You are fixing a trip-up");
    expect(client.generateFix).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Send to Claude Code and generate" }));
    await waitFor(() => expect(client.generateFix).toHaveBeenCalledWith("g1", undefined, undefined));
    expect(client.acknowledge).toHaveBeenCalledWith("fix", "global", { provider: "claude", shape: "fix-v3" });
  });

  it("generates without asking again once the scope is acknowledged", async () => {
    const client = renderApp(fakeClient({ fixPrompt: vi.fn(async () => ({ ...preview, acknowledged: true })) }));
    await userEvent.click(await screen.findByRole("button", { name: "Generate fix" }));
    await waitFor(() => expect(client.generateFix).toHaveBeenCalled());
    expect(screen.queryByLabelText("Prompt")).toBeNull();
    expect(client.acknowledge).not.toHaveBeenCalled();
  });

  it("shows a ready fix's diff and applies it", async () => {
    const client = renderApp(fakeClient({ fixes: vi.fn(async () => [proposal()]) }));
    expect(await screen.findByText("Suggested fix: skill edit")).toBeTruthy();
    expect(screen.getByText("+This file is 126 lines.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Apply and watch" }));
    await waitFor(() => expect(client.applyFix).toHaveBeenCalledWith(7));
  });

  it("shows text-only fixes (hooks, lint rules) without apply", async () => {
    renderApp(fakeClient({ fixes: vi.fn(async () => [proposal({ kind: "hook", applicable: false })]) }));
    expect(await screen.findByText(/Hooks are shown as text only/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Apply and watch" })).toBeNull();
  });

  it("shows read-only trip-ups without generate or apply", async () => {
    renderApp(fakeClient({ tripups: vi.fn(async () => [summary(readOnlyTripup)]) }));
    expect(await screen.findByText(/which Tripup never edits/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Generate fix" })).toBeNull();
    expect(screen.getByText("notion-search")).toBeTruthy();
  });

  it("splits an unused-skill roll-up into skills agents can load (fixable, one at a time) and manual-only skills", async () => {
    const [manual, loadable] = ["/Users/me/.agents/skills/release", "/Users/me/.agents/skills/deploy"];
    const rollup: TripupDetail = {
      ...globalTripup,
      key: "u1",
      detector: "unused_skill",
      title: "2 skills unused in 40 sessions over 30 days (1 manual-only)",
      document: null,
      members: [manual, loadable],
      manualOnlyMembers: [manual],
      fixPerMember: true,
    };
    const client = fakeClient({ tripups: vi.fn(async () => [summary(rollup)]), tripup: vi.fn(async () => rollup), fixes: vi.fn(async () => []) });
    renderApp(client);
    expect(await screen.findByText("Agents can load these, but didn't (1) · each is fixed on its own")).toBeTruthy();
    expect(screen.getByText(/^Manual-only \(1\): you have to invoke these yourself/)).toBeTruthy();
    const picker = screen.getByRole("radiogroup", { name: "Skill to fix" });
    expect(within(picker).getAllByRole("radio").map((r) => r.textContent)).toEqual(["~/.agents/skills/deploy"]);
    expect(within(picker).getByRole("radio").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("~/.agents/skills/release").closest("[role=radiogroup]")).toBeNull();
    // The button names the skill picked and sits right under the picker, above the skills it can't fix.
    const generate = await screen.findByRole("button", { name: "Generate fix for deploy" });
    expect(generate.compareDocumentPosition(screen.getByText("~/.agents/skills/release")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(generate);
    await waitFor(() => expect(client.fixPrompt).toHaveBeenCalledWith("u1", undefined, loadable));
  });

  it("offers no fix when every unused skill is manual-only", async () => {
    const skills = ["/Users/me/.agents/skills/release", "/Users/me/.agents/skills/ship"];
    const rollup: TripupDetail = {
      ...globalTripup,
      key: "u2",
      detector: "unused_skill",
      title: "2 skills unused in 40 sessions over 30 days (2 manual-only)",
      document: null,
      applicable: false,
      noFixReason: "manual_only",
      members: skills,
      manualOnlyMembers: skills,
      fixPerMember: false,
    };
    renderApp(fakeClient({ tripups: vi.fn(async () => [summary(rollup)]), tripup: vi.fn(async () => rollup) }));
    expect(await screen.findByText(/Every skill here is manual-only: agents never load them on their own, so there is nothing to fix/)).toBeTruthy();
    expect(screen.getByText(/^Manual-only \(2\): you have to invoke these yourself/)).toBeTruthy();
    expect(screen.queryByText(/Agents can load these/)).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "Skill to fix" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Generate fix" })).toBeNull();
  });

  it("keeps an all-manual-only roll-up of the user's own skills in the list, tagged Manual-only, apart from read-only plugin roll-ups", async () => {
    const manual = summary({
      ...globalTripup,
      key: "m1",
      detector: "unused_skill",
      title: "2 skills unused in 40 sessions over 30 days (2 manual-only)",
      scope: { kind: "project", projectId: 1 },
      document: null,
      sessions: 0,
      agents: [],
      applicable: false,
      noFixReason: "manual_only",
    });
    const plugin = summary({ ...readOnlyTripup, key: "x1", title: "plugin x1: skills unused" });
    renderApp(fakeClient({ tripups: vi.fn(async () => [manual, plugin, summary(globalTripup)]) }));
    const options = await rows("Trip-ups");
    // Fixable first, then the manual-only roll-up; the plugin roll-up stays in the collapsed read-only group.
    expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining("past the end"), expect.stringContaining("(2 manual-only)")]);
    expect(within(options[1]!).getByText("Manual-only")).toBeTruthy();
    expect(within(options[1]!).queryByText("Read-only")).toBeNull();
    const group = screen.getByRole("button", { name: /Plugin skills you never use \(read-only\) · 1/ });
    await userEvent.click(group);
    const plugins = (await rows("Plugin skills you never use")).find((o) => o.textContent?.includes("plugin x1"))!;
    expect(within(plugins).getByText("Read-only")).toBeTruthy();
    expect(within(plugins).queryByText("Manual-only")).toBeNull();
  });

  it("shows every scope by default, fixable first, with read-only plugin roll-ups grouped at the bottom", async () => {
    const plugin = (key: string, sessions: number) => summary({ ...readOnlyTripup, key, title: `plugin ${key}: skills unused`, sessions });
    const project = summary({ ...globalTripup, key: "p1", title: "Project trip-up", scope: { kind: "project", projectId: 1 }, sessions: 2 });
    const tripups = vi.fn(async () => [plugin("x1", 50), summary(globalTripup), plugin("x2", 40), project]);
    const client = renderApp(fakeClient({ tripups }));
    const options = await rows("Trip-ups");
    await waitFor(() => expect(tripups).toHaveBeenCalledWith(undefined));
    expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining("past the end"), expect.stringContaining("Project trip-up")]);
    expect(options[1]!.textContent).toContain("Project: Backbone");
    const group = screen.getByRole("button", { name: /Plugin skills you never use \(read-only\) · 2/ });
    expect(group.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(group);
    expect([...(await rows("Trip-ups")), ...(await rows("Plugin skills you never use"))].map((o) => o.textContent)).toEqual([
      expect.stringContaining("past the end"),
      expect.stringContaining("Project trip-up"),
      expect.stringContaining("plugin x1"),
      expect.stringContaining("plugin x2"),
    ]);
    // Selecting a plugin roll-up doesn't pin the group open: it closes, and the detail stays.
    await userEvent.click(screen.getByRole("radio", { name: /plugin x1/ }));
    await waitFor(() => expect(client.tripup).toHaveBeenLastCalledWith("x1"));
    const detail = (await screen.findByRole("heading", { level: 2 })).textContent;
    await userEvent.click(group);
    expect(group.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("radiogroup", { name: "Plugin skills you never use" })).toBeNull();
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(detail);
    // Global skills is its own view, labeled as such.
    await userEvent.click(screen.getByRole("button", { name: "Scope" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: /^Global skills/ }));
    await waitFor(() => expect(tripups).toHaveBeenCalledWith("global"));
    expect(screen.getByRole("button", { name: "Scope" }).textContent).toContain("Global skills");
  });

  it("switches scope from the toolbar menu", async () => {
    const client = renderApp();
    await userEvent.click(await screen.findByRole("button", { name: "Scope" }));
    await userEvent.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: /Backbone/ }));
    await waitFor(() => expect(client.tripups).toHaveBeenCalledWith("project:1"));
    expect(screen.getByRole("button", { name: "Scope" }).textContent).toContain("Backbone");
  });

  it("opens the command bar with ⌘K and goes where the picked command says", async () => {
    renderApp();
    await screen.findByRole("radio", { name: /past the end/ });
    await userEvent.keyboard("{Meta>}k{/Meta}");
    await userEvent.type(await screen.findByPlaceholderText(/^Search trip-ups/), "settings");
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByText("Write fixes")).toBeTruthy();
    expect(screen.queryByPlaceholderText(/^Search trip-ups/)).toBeNull();
  });

  it("hands a ⌘K search to Files as a path search across the whole project", async () => {
    localStorage.setItem("tripup.scope.v2", "project:1");
    const client = renderApp(fakeClient({ files: vi.fn(async () => ({ files: [], total: 0 })) }));
    await userEvent.keyboard("{Meta>}k{/Meta}");
    await userEvent.type(await screen.findByPlaceholderText(/^Search trip-ups, file paths/), "router.ts");
    expect(screen.queryByText("Nothing matches.")).toBeNull();
    await userEvent.click(screen.getByRole("option", { name: "Search file paths in Backbone for “router.ts”" }));
    expect((await screen.findByRole("searchbox", { name: "Search files by path" }) as HTMLInputElement).value).toBe("router.ts");
    await waitFor(() => expect(client.files).toHaveBeenCalledWith("project:1", undefined, "router.ts"));
  });

  it("says monitoring is paused, without a celebration, when every session source is off", async () => {
    const off = { ...(await fakeClient().settings()), sources: { claude: false, codex: false, antigravity: false } };
    renderApp(fakeClient({ tripups: vi.fn(async () => []), settings: vi.fn(async () => off) }));
    expect(await screen.findByText(/Every session source is off in Settings/)).toBeTruthy();
    expect(screen.queryByText(/No trip-ups in/)).toBeNull();
    expect(screen.queryByText(/Watching/)).toBeNull();
    expect(document.querySelector('.mascot[data-state="happy"]')).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Monitoring paused" }));
    expect(await screen.findByText("Write fixes")).toBeTruthy();
  });
});

describe("follow-up", () => {
  it("shows a failing fix's squares, ladder, and the stronger fix", async () => {
    const detail = followup();
    const client = fakeClient({ followups: vi.fn(async () => [followupSummary(detail)]), followup: vi.fn(async () => detail) });
    renderApp(client);
    await openSection("Follow-up");
    expect(await screen.findByText(/Not working\. Agents still tripped in 6 of 10 sessions/)).toBeTruthy();
    expect(screen.getByLabelText("Before fix: 1 of 2 tripped")).toBeTruthy();
    expect(document.querySelector('[aria-current="step"]')?.textContent).toBe("Doc edit");
    await userEvent.click(screen.getByRole("button", { name: "Try a skill edit instead" }));
    expect(await screen.findByText(/The previous fix did not work/)).toBeTruthy();
  });

  it("generates a stronger fix while the failing one is still applied", async () => {
    const detail = followup();
    const client = fakeClient({
      followups: vi.fn(async () => [followupSummary(detail)]),
      followup: vi.fn(async () => detail),
      fixes: vi.fn(async () => [proposal({ status: "applied", appliedAt: "2026-12-10T10:00:00.000Z" })]),
      fixPrompt: vi.fn(async () => ({ ...preview, acknowledged: true })),
    });
    renderApp(client);
    await openSection("Follow-up");
    await userEvent.click(await screen.findByRole("button", { name: "Try a skill edit instead" }));
    await userEvent.click(await screen.findByRole("button", { name: "Generate a stronger fix" }));
    await waitFor(() => expect(client.generateFix).toHaveBeenCalledWith("g1", 7, undefined));
    expect(client.fixPrompt).toHaveBeenCalledWith("g1", 7, undefined);
  });

  it("keeps the escalated member of a roll-up after generating", async () => {
    const [a, b] = ["/Users/me/.agents/skills/a", "/Users/me/.agents/skills/b"];
    const rollup = { ...globalTripup, key: "r1", detector: "unused_skill" as const, title: "2 skills unused", members: [a, b], fixPerMember: true };
    const failing = proposal({ id: 9, tripupKey: "r1", member: b, status: "applied", appliedAt: "2026-12-10T10:00:00.000Z" });
    let generated = false;
    const detail = followup({ proposalId: 9, tripupKey: "r1" });
    const client = fakeClient({
      tripups: vi.fn(async () => [summary(globalTripup), summary(rollup)]),
      tripup: vi.fn(async (key: string) => (key === "r1" ? rollup : globalTripup)),
      followups: vi.fn(async () => [followupSummary(detail)]),
      followup: vi.fn(async () => detail),
      fix: vi.fn(async () => failing),
      fixes: vi.fn(async () => (generated ? [failing, proposal({ id: 10, tripupKey: "r1", member: b, status: "generating", kind: null, changes: [] })] : [failing])),
      fixPrompt: vi.fn(async () => ({ ...preview, acknowledged: true })),
      generateFix: vi.fn(async () => {
        generated = true;
        return proposal({ id: 10, tripupKey: "r1", member: b, status: "generating", kind: null, changes: [] });
      }),
    });
    renderApp(client);
    await openSection("Follow-up");
    await userEvent.click(await screen.findByRole("button", { name: "Try a skill edit instead" }));
    await userEvent.click(await screen.findByRole("button", { name: "Generate a stronger fix" }));
    await waitFor(() => expect(client.generateFix).toHaveBeenCalledWith("r1", 9, b));
    // Escalation is done; the panel stays on member b and shows its generation.
    expect(await screen.findByText(/Writing a fix with Claude Code/)).toBeTruthy();
  });

  it("says to commit and merge when no session has the fix yet", async () => {
    const detail = followup({ verdict: "not_merged", nextRung: null });
    renderApp(fakeClient({ followups: vi.fn(async () => [followupSummary(detail)]), followup: vi.fn(async () => detail) }));
    await openSection("Follow-up");
    expect(await screen.findByText(/No session has the fix yet: commit and merge it/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /instead/ })).toBeNull();
  });

  it("says so when nothing was applied yet", async () => {
    renderApp();
    await openSection("Follow-up");
    expect(await screen.findByText(/Nothing to follow up/)).toBeTruthy();
  });
});

describe("live state", () => {
  it("resyncs the sweep state and reloads resources whenever the event stream reopens", async () => {
    const idle = await fakeClient().status();
    const scanning = { ...idle, sweep: { running: true, progress: { done: 120, total: 2706 }, last: null, lastError: null } };
    const done = { ...idle, sweep: { running: false, progress: null, last: null, lastError: null } };
    let opens = 0;
    const status = vi.fn(async () => (opens > 1 ? done : scanning));
    const events = vi.fn(async (_onEvent: unknown, signal?: AbortSignal, onOpen?: () => void) => {
      opens++;
      onOpen?.();
      // The first stream drops before the sweep_done event is sent; the second stays open.
      if (opens === 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        throw new Error("stream dropped");
      }
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    const tripups = vi.fn(async () => []);
    renderApp(fakeClient({ status, events, tripups }));
    expect(await screen.findByText(/Reading your sessions \(120 of 2,706 files\)/)).toBeTruthy();
    expect(await screen.findByText(/No trip-ups in All projects/, {}, { timeout: 3000 })).toBeTruthy();
    expect(tripups.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("ignores a status response older than an event that arrived meanwhile", async () => {
    const idle = await fakeClient().status();
    const scanning = { ...idle, sweep: { running: true, progress: { done: 1, total: 9 }, last: null, lastError: null } };
    let answer: (value: typeof scanning) => void = () => {};
    const status = vi.fn(() => new Promise<typeof scanning>((resolve) => (answer = resolve)));
    const events = vi.fn(async (onEvent: (event: { type: string; stats?: unknown }) => void, signal?: AbortSignal, onOpen?: () => void) => {
      onOpen?.();
      onEvent({ type: "sweep_done", stats: {} });
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    renderApp(fakeClient({ status, events, tripups: vi.fn(async () => []) }));
    expect(await screen.findByText(/No trip-ups in All projects/)).toBeTruthy();
    answer(scanning);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText(/Reading your sessions/)).toBeNull();
  });

  it("polls a generating fix in case its completion event was missed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let generating = true;
      const fixes = vi.fn(async () => [generating ? proposal({ status: "generating", kind: null, changes: [] }) : proposal()]);
      renderApp(fakeClient({ fixes }));
      expect(await screen.findByText(/Writing a fix with Claude Code/)).toBeTruthy();
      generating = false;
      await vi.advanceTimersByTimeAsync(5000);
      expect(await screen.findByText("Suggested fix: skill edit")).toBeTruthy();
      const calls = fixes.mock.calls.length;
      await vi.advanceTimersByTimeAsync(15000);
      expect(fixes.mock.calls.length).toBe(calls); // no polling once it is done
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("skills and docs", () => {
  it("shows global documents as ~/… and project documents relative to the project, in the list and the detail", async () => {
    const project = documentUsage({
      document: { id: 8, path: "/Users/me/Backbone/AGENTS.md", relPath: "AGENTS.md", skillName: null, readOnly: false, scope: { kind: "project", projectId: 1 }, kind: "instructions" },
      touches: 1,
    });
    renderApp(fakeClient({ usage: vi.fn(async () => [documentUsage(), project]) }));
    await openSection("Skills and docs");
    const list = await screen.findByRole("radio", { name: /~\/\.claude\/skills\/pr-board\/SKILL\.md/ });
    // In All, a project document names its project.
    expect(screen.getByRole("radio", { name: /^AGENTS\.md/ }).textContent).toContain("Project: Backbone");
    await userEvent.click(list);
    expect((await screen.findByRole("heading", { level: 2 })).textContent).toBe("~/.claude/skills/pr-board/SKILL.md");
    await userEvent.click(screen.getByRole("radio", { name: /^AGENTS\.md/ }));
    await waitFor(() => expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("AGENTS.md"));
  });

  it("says why sections show fewer reads than the document", async () => {
    renderApp(fakeClient({ usage: vi.fn(async () => [documentUsage()]) }));
    await openSection("Skills and docs");
    expect((await screen.findByTestId("read-mapping")).textContent).toBe("0 of 12 reads mapped to this version's sections; 12 not mapped (file changed since).");
  });

  it("says which section reads are assumed to be of this version", async () => {
    const usage = documentUsage({ readMapping: { mapped: 11, assumed: 11, changedSince: 0, rangeUnknown: 1 } });
    renderApp(fakeClient({ usage: vi.fn(async () => [usage]) }));
    await openSection("Skills and docs");
    expect((await screen.findByTestId("read-mapping")).textContent).toBe(
      "11 of 12 reads mapped to this version's sections; 1 not mapped (line range unknown). 11 were read before Tripup first saw the file and are assumed to be of this version, as no change has been observed since.",
    );
  });
});

describe("files and file trip-ups", () => {
  const misled: TripupDetail = {
    ...globalTripup,
    key: "m1",
    detector: "misled_by_file",
    scope: { kind: "project", projectId: 1 },
    subject: "docs/setup.md",
    title: "Agents were corrected after reading docs/setup.md",
    document: null,
    fileKind: "docs",
    projects: [{ projectId: 1, name: "Backbone", sessions: 2, findings: 2 }],
    explanation: "You corrected agents right after they read this file.",
    blames: [
      {
        file: "docs/setup.md",
        sessionId: 7,
        agent: "codex",
        ts: "2026-12-18T10:00:00.000Z",
        rule: "Use pnpm install, not npm install.",
        why: "The setup steps still say npm.",
        message: "no, we use pnpm here, the doc is outdated",
        linesRead: "1-20",
        quote: "Run npm install to set up.",
      },
    ],
  };

  it("shows why you corrected the agent: what you wrote, the line it read, and why it misled it", async () => {
    renderApp(fakeClient({ tripups: vi.fn(async () => [summary(misled)]), tripup: vi.fn(async () => misled) }));
    const row = await screen.findByRole("radio", { name: /corrected after reading docs\/setup\.md/ });
    expect(row.textContent).toContain("Misled by file");
    expect(row.textContent).toContain("Docs");
    expect(await screen.findByText("Why you corrected the agent (1)")).toBeTruthy();
    expect(screen.getByText("“no, we use pnpm here, the doc is outdated”")).toBeTruthy();
    expect(screen.getByText("Run npm install to set up.").closest("span")!.textContent).toBe("read lines 1-20: Run npm install to set up.");
    expect(screen.getByText("The setup steps still say npm.")).toBeTruthy();
    // The correction itself is the evidence: no separate "What happened".
    expect(screen.queryByText("What happened")).toBeNull();
  });

  const file = (relPath: string, kind: "code" | "docs", fields: { blamed?: number; tripupKey?: string | null; reads?: number } = {}) => ({
    relPath,
    kind,
    touches: fields.reads ?? 3,
    reads: fields.reads ?? 3,
    edits: 0,
    sessions: 2,
    firstTouched: "2026-12-01T10:00:00.000Z",
    lastTouched: "2026-12-18T10:00:00.000Z",
    byAgent: { claude: fields.reads ?? 3 },
    blamed: fields.blamed ?? 0,
    tripupKey: fields.tripupKey ?? null,
  });

  it("asks for a project, then lists its files, blamed first, filters by kind, and opens a file's trip-up", async () => {
    // The core lists the first files and counts the rest; a path search reaches all of them.
    const files = vi.fn(async (_scope: string, kind?: string, q?: string) => {
      const listed = [file("docs/setup.md", "docs", { blamed: 2, tripupKey: "m1" }), file("src/db.ts", "code", { reads: 40 })].filter(
        (f) => (!kind || f.kind === kind) && (!q || f.relPath.includes(q)),
      );
      return { files: listed, total: q ? listed.length : listed.length + 1200 };
    });
    const detectOn = { ...(await fakeClient().settings()), detect: { provider: "ollama" as const, model: null } };
    const client = renderApp(fakeClient({ files, settings: vi.fn(async () => detectOn), tripups: vi.fn(async () => [summary(misled)]), tripup: vi.fn(async () => misled) }));
    await openSection("Files");
    await userEvent.click(await screen.findByRole("button", { name: /Backbone/ }));
    const options = await rows("Files");
    expect(options.map((o) => o.textContent)).toEqual([expect.stringContaining("docs/setup.md2 corrections"), expect.stringContaining("src/db.ts")]);
    expect(client.files).toHaveBeenCalledWith("project:1", undefined, undefined);
    expect(screen.getByText("Showing 2 of 1,202 files, most touched first")).toBeTruthy();
    expect(screen.getByText("1,200 less touched files are not listed. Search by path to find them.")).toBeTruthy();
    expect((await screen.findByRole("heading", { level: 2 })).textContent).toBe("docs/setup.md");

    await userEvent.type(screen.getByRole("searchbox", { name: "Search files by path" }), "db");
    await waitFor(() => expect(client.files).toHaveBeenCalledWith("project:1", undefined, "db"));
    await waitFor(async () => expect((await rows("Files")).map((o) => o.textContent)).toEqual([expect.stringContaining("src/db.ts")]));
    expect(screen.getByText("1 file")).toBeTruthy();
    await userEvent.clear(screen.getByRole("searchbox", { name: "Search files by path" }));

    await userEvent.click(screen.getByRole("radio", { name: "Code" }));
    await waitFor(() => expect(client.files).toHaveBeenCalledWith("project:1", "code", undefined));
    await waitFor(async () => expect((await rows("Files")).map((o) => o.textContent)).toEqual([expect.stringContaining("src/db.ts")]));
    expect(await screen.findByText("No correction traced a mistake back to this file.")).toBeTruthy();

    await userEvent.click(screen.getByRole("radio", { name: "All" }));
    await userEvent.click(await screen.findByRole("radio", { name: /docs\/setup\.md/ }));
    await userEvent.click(await screen.findByRole("button", { name: "See why and fix it" }));
    expect(await screen.findByText("Why you corrected the agent (1)")).toBeTruthy();
  });

  it("says correction detection is off instead of implying the file misled no one", async () => {
    renderApp(fakeClient({ files: vi.fn(async () => ({ files: [file("src/db.ts", "code")], total: 1 })) }));
    await openSection("Files");
    await userEvent.click(await screen.findByRole("button", { name: /Backbone/ }));
    expect(await screen.findByText(/Correction detection is off/)).toBeTruthy();
    expect(screen.queryByText("No correction traced a mistake back to this file.")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Set up correction detection" }));
    expect(await screen.findByText("Find corrections in your messages")).toBeTruthy();
  });

  it("explains how the first project appears instead of an empty list to pick from", async () => {
    renderApp(fakeClient({ scopes: vi.fn(async () => scopes.filter((s) => s.scope.kind !== "project")) }));
    await openSection("Files");
    expect(await screen.findByText(/a project appears once Tripup reads a session an agent ran inside a git repository/)).toBeTruthy();
    expect(screen.queryByText(/Pick one/)).toBeNull();
    expect(screen.getByText("Watching 3 agents · no projects yet")).toBeTruthy();
  });

  it("returns to the selected file, scrolled into view, after visiting another screen", async () => {
    // jsdom has no layout, so record what the list asks to scroll to.
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.textContent ?? "");
    };
    onTestFinished(() => {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    });
    const many = Array.from({ length: 60 }, (_, i) => file(`src/f${String(i).padStart(2, "0")}.ts`, "code"));
    renderApp(fakeClient({ files: vi.fn(async () => ({ files: many, total: many.length })) }));
    await openSection("Files");
    await userEvent.click(await screen.findByRole("button", { name: /Backbone/ }));
    await userEvent.click(await screen.findByRole("radio", { name: /src\/f59\.ts/ }));
    await openSection("Settings");
    await openSection("Files");
    expect((await screen.findByRole("radio", { name: /src\/f59\.ts/ })).getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(scrolled.at(-1)).toContain("src/f59.ts"));
  });
});

describe("settings", () => {
  it("shows provider status and saves a provider change", async () => {
    const client = renderApp();
    await openSection("Settings");
    const fix = await screen.findByRole("radiogroup", { name: "Write fixes: provider" });
    expect(within(fix).getByRole("radio", { name: /Claude Code/ }).getAttribute("aria-checked")).toBe("true");
    expect(within(fix).getByRole("radio", { name: /Codex/ }).textContent).toContain("Not signed in");
    expect(within(fix).getByRole("radio", { name: /Ollama/ }).textContent).toContain("Not running");
    const detect = screen.getByRole("radiogroup", { name: "Find corrections in your messages: provider" });
    await userEvent.click(within(detect).getByRole("radio", { name: /Claude Code/ }));
    await waitFor(() => expect(client.updateSettings).toHaveBeenCalledWith({ detect: { provider: "claude", model: null } }));
  });

  it("lists projects waiting for the detect prompt to be reviewed, and acknowledges what was shown", async () => {
    const waiting = { provider: "claude" as const, local: false, waiting: ["project:1"] };
    const detectStatus = vi.fn(async () => waiting);
    const client = renderApp(
      fakeClient({
        detectStatus,
        acknowledge: vi.fn(async () => {
          waiting.waiting = [];
          return { role: "detect", scope: "project:1", provider: "claude", acknowledgedAt: "2026-12-20T10:00:00.000Z" };
        }),
      }),
    );
    // Trip-ups says detection is waiting, and leads to Settings.
    await userEvent.click(await screen.findByRole("button", { name: "Review in Settings" }));
    const group = await screen.findByRole("group", { name: "Projects waiting for your OK" });
    expect(group.textContent).toMatch(/Waiting for your OK in 1 project/);
    await userEvent.click(within(group).getByRole("button", { name: "Review prompt" }));
    expect(client.detectPrompt).toHaveBeenCalledWith("project:1");
    expect((await screen.findByLabelText("Prompt")).textContent).toBe("Classify these messages…");
    await userEvent.click(screen.getByRole("button", { name: "Send to Claude Code for Backbone" }));
    await waitFor(() => expect(client.acknowledge).toHaveBeenCalledWith("detect", "project:1", { provider: "claude", shape: "detect-v1" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Projects waiting for your OK" })).toBeNull());
  });
});
