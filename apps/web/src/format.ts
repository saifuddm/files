import type { Agent, DetectorName, FileKind, FixKind, FollowupVerdict, ProviderId, Scope, ScopeSummary } from "@tripup/contracts";

export const DETECTOR_LABEL: Record<DetectorName, string> = {
  read_past_end: "Read past end",
  missing_file: "Missing file",
  reread_loop: "Re-read loop",
  unused_skill: "Unused skill",
  repeated_correction: "Repeated correction",
  misled_by_file: "Misled by file",
};

export const FILE_KIND_LABEL: Record<FileKind, string> = {
  code: "Code",
  test: "Test",
  docs: "Docs",
  config: "Config",
  instructions: "Instructions",
  skill: "Skill",
};

export const FIX_KIND_LABEL: Record<FixKind, string> = {
  file_edit: "File edit",
  doc_edit: "Doc edit",
  skill_edit: "Skill edit",
  skill_description: "Skill description",
  remove_reference: "Remove reference",
  hook: "Hook",
  lint_rule: "Lint rule",
};

export const AGENT_LABEL: Record<Agent, string> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" };

export const PROVIDER_LABEL: Record<ProviderId, string> = { claude: "Claude Code", codex: "Codex", ollama: "Ollama" };

export const VERDICT_LABEL: Record<FollowupVerdict, string> = {
  no_baseline: "Counting",
  not_merged: "Not merged yet",
  watching: "Watching",
  working: "Working",
  failing: "Not working",
  inconclusive: "Inconclusive",
};

export type Tone = "success" | "warning" | "danger" | "neutral" | "info";

export const VERDICT_TONE: Record<FollowupVerdict, Tone> = {
  no_baseline: "neutral",
  not_merged: "warning",
  watching: "info",
  working: "success",
  failing: "danger",
  inconclusive: "neutral",
};

export function agentsLabel(agents: readonly Agent[]): string {
  if (agents.length === 0) return "No agent";
  if (agents.length === 1) return `${AGENT_LABEL[agents[0]!]} only`;
  return agents.map((agent) => AGENT_LABEL[agent]).join(", ");
}

/** The app's default view: every scope (global skills and every project). The API takes no scope for it. */
export const ALL_SCOPE = "all";

/** The `scope` query for a view: none for All. */
export const apiScope = (key: string): string | undefined => (key === ALL_SCOPE ? undefined : key);

export const scopeKeyOf = (scope: Scope) => (scope.kind === "global" ? "global" : `project:${scope.projectId}`);

/** "Global skill" or "Project: name". */
export function scopeTag(scope: Scope, scopes: readonly ScopeSummary[] | undefined): string {
  if (scope.kind === "global") return "Global skill";
  const label = scopes?.find((s) => s.key === scopeKeyOf(scope))?.label;
  return `Project: ${label ?? `#${scope.projectId}`}`;
}

const number = new Intl.NumberFormat("en-US");
export const count = (n: number) => number.format(n);
export const plural = (n: number, one: string, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

const shortDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
export const day = (iso: string) => shortDate.format(new Date(iso));

/** "on Dec 3" or "Dec 3 – Dec 20": when a file or document was first and last touched. */
export const firstToLast = (first: string, last: string) => (day(first) === day(last) ? `on ${day(last)}` : `${day(first)} – ${day(last)}`);

export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return day(iso);
}

/** `~/…` for paths under the home directory (guessed from /Users/<name>). */
export function tildify(path: string): string {
  return path.replace(/^\/Users\/[^/]+(?=\/|$)/, "~");
}
