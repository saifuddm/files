import { z } from "zod";
import type { DetectEvent, FindingDraft } from "./detectors.ts";

/**
 * repeated_correction (docs/ARCHITECTURE.md, Detectors): the user corrected the agent, and the same
 * rule recurs across sessions. Typed user messages (the structural filter is in ingest) are
 * prefiltered by wording; each candidate session goes to the `detect` provider in one call, which
 * returns the corrections it contains; rules are clustered across sessions in a scope.
 */

/** Wording that suggests the user is correcting the agent. Only these messages are sent. */
const CORRECTION_CUES =
  /\b(no|nope|don'?t|do not|stop|instead|wrong|not what|i said|i told you|told you|again|never|always|should(?:n'?t| not)? have|why did you|you forgot|you didn'?t|you missed|not supposed|revert|undo|we use|use \S+ not|rather than)\b/i;
const MAX_MESSAGE_CHARS = 1500;
const ACTIONS_BEFORE = 8;
const MAX_CANDIDATES_PER_SESSION = 12;

export function isCorrectionCandidate(text: string): boolean {
  return CORRECTION_CUES.test(text);
}

export const ClassifyOutput = z.strictObject({
  corrections: z.array(
    z.strictObject({
      messageId: z.string(),
      rule: z.string(),
      appliesTo: z.strictObject({ tool: z.string().nullable(), pattern: z.string().nullable() }),
    }),
  ),
});
export type ClassifyOutput = z.infer<typeof ClassifyOutput>;

export interface CandidateMessage {
  /** The message's dedupe key, stable across re-ingest. */
  key: string;
  text: string;
  /** The agent's actions just before the message, one line each. */
  actions: string[];
}

/** User messages worth classifying, each with the agent actions that preceded it. */
export function correctionCandidates(events: Array<DetectEvent & { dedupeKey: string | null }>): CandidateMessage[] {
  const candidates: CandidateMessage[] = [];
  const recent: string[] = [];
  for (const event of events) {
    if (event.kind === "user_message") {
      const text = String(event.data.text ?? "");
      if (event.dedupeKey && isCorrectionCandidate(text)) candidates.push({ key: event.dedupeKey, text: text.slice(0, MAX_MESSAGE_CHARS), actions: recent.slice(-ACTIONS_BEFORE) });
      recent.length = 0;
      continue;
    }
    const action = describeAction(event);
    if (action) recent.push(action);
  }
  return candidates.slice(-MAX_CANDIDATES_PER_SESSION);
}

function describeAction(event: DetectEvent): string | null {
  switch (event.kind) {
    case "exec":
      return `ran: ${String(event.data.command ?? "").slice(0, 200)}`;
    case "edit":
      return `edited: ${event.path}`;
    case "skill_load":
      return `loaded skill: ${String(event.data.name ?? "")}`;
    case "tool_error":
      return `tool error (${event.data.tool ?? "?"}): ${String(event.data.message ?? "").slice(0, 120)}`;
    default:
      return null;
  }
}

/** Bump when classifyPrompt changes what it sends: acknowledgements cover one shape. */
export const CLASSIFY_PROMPT_SHAPE = "detect/1";

/** The prompt for one session's classification. Message IDs are positions, mapped back to keys. */
export function classifyPrompt(candidates: CandidateMessage[]): string {
  const messages = candidates
    .map((candidate, i) => [`<message id="m${i + 1}">`, "Agent actions just before:", ...(candidate.actions.length ? candidate.actions.map((a) => `- ${a}`) : ["- (none)"]), "User wrote:", candidate.text, "</message>"].join("\n"))
    .join("\n\n");
  return `You review messages a developer typed to a coding agent. Find the messages that correct the agent: the developer tells it that something it did, or was about to do, is wrong, and states (or implies) how it should work instead.

Only count corrections of how the agent itself works: its process, tools, commands, communication, scope, or this repository's conventions. Leave out product, design, and spec decisions the developer makes while discussing a feature or reviewing code with the agent (for example "the free plan allows three projects" or "cache this per user"): those are answers and review comments, not corrections of the agent. When unsure, leave the message out.

For each correction, write the rule the agent should follow from now on as one short imperative sentence that would make sense in an AGENTS.md file (for example "Use pnpm, not npm, in this repository."). Leave out one-off requests, new tasks, questions, approvals, and feedback about a single result that is not a reusable rule. appliesTo names the tool or command the rule governs (tool: "shell", "edit", "git", a CLI name, or null) and a short pattern it applies to (for example "npm install", or null).

Return {"corrections": []} when none of the messages is a correction.

${messages}`;
}

/** Maps the provider's message IDs (m1, m2, …) back to message keys; drops unknown IDs. */
export function correctionsFromOutput(output: ClassifyOutput, candidates: CandidateMessage[]) {
  return output.corrections.flatMap((correction) => {
    const index = Number(/^m(\d+)$/.exec(correction.messageId.trim())?.[1]) - 1;
    const candidate = candidates[index];
    const rule = correction.rule.trim();
    if (!candidate || !rule) return [];
    return [{ messageKey: candidate.key, rule, tool: correction.appliesTo.tool, pattern: correction.appliesTo.pattern }];
  });
}

// ---------------------------------------------------------------------------------------------
// Clustering

const STOPWORDS = new Set(
  "a an the to of in on for and or but is are be it this that these those with when always never do does don't dont not no use using should must from by as at into than then you your we our".split(" "),
);
/** Rules whose token sets overlap at least this much (Jaccard) are one cluster. */
export const CLUSTER_OVERLAP = 0.5;
export const MIN_CLUSTER_SESSIONS = 2;

export function ruleTokens(rule: string): Set<string> {
  return new Set(
    rule
      .toLowerCase()
      .replace(/[^a-z0-9_./@-]+/g, " ")
      .split(" ")
      // Path and package punctuation stays inside a token; at its edges it is sentence punctuation.
      .map((token) => token.replace(/^[./@-]+|[./@-]+$/g, ""))
      .filter((token) => token.length > 1 && !STOPWORDS.has(token)),
  );
}

function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared++;
  return shared / (a.size + b.size - shared);
}

/**
 * A rule that forbids ("Don't use npm") rather than prescribes ("Use npm"). The stopwords drop the
 * negation from the tokens, so polarity is kept separately: opposite rules never share a cluster.
 */
export function isNegatedRule(rule: string): boolean {
  return /^\s*(?:please\s+)?(?:don'?t|do not|never|avoid|stop|no longer|not)\b/i.test(rule);
}

export interface StoredCorrection {
  sessionId: number;
  scopeProjectId: number;
  eventId: number;
  ts: string;
  rule: string;
}

/** A cluster of a project's corrections; stored, so a cluster keeps its founding rule (the subject) for good. */
export interface CorrectionCluster {
  /** null for a cluster founded by this clustering, not yet stored. */
  id: number | null;
  rule: string;
  negated: boolean;
}

/**
 * Clusters a scope's corrections and returns one finding per session for clusters seen in 2+
 * sessions. Corrections join, oldest first, the first cluster (stored ones first, in order) of the
 * same polarity whose founding rule has the same normalized tokens or overlaps it; a correction that
 * joins none founds a new cluster (returned in `created`, to be stored). The founding rule is the
 * subject, so a trip-up keeps its key whatever order sessions are classified in.
 */
export function clusterCorrections(corrections: StoredCorrection[], existing: CorrectionCluster[] = []): { findings: FindingDraft[]; created: CorrectionCluster[] } {
  const clusters = existing.map((cluster) => {
    const tokens = ruleTokens(cluster.rule);
    return { cluster, tokens, normalized: [...tokens].sort().join(" "), members: [] as StoredCorrection[] };
  });
  const created: CorrectionCluster[] = [];
  for (const correction of [...corrections].sort((a, b) => a.ts.localeCompare(b.ts) || a.eventId - b.eventId)) {
    const tokens = ruleTokens(correction.rule);
    const normalized = [...tokens].sort().join(" ");
    const negated = isNegatedRule(correction.rule);
    const found = clusters.find((c) => c.cluster.negated === negated && (c.normalized === normalized || overlap(c.tokens, tokens) >= CLUSTER_OVERLAP));
    if (found) found.members.push(correction);
    else {
      const cluster = { id: null, rule: correction.rule, negated };
      created.push(cluster);
      clusters.push({ cluster, tokens, normalized, members: [correction] });
    }
  }
  const findings: FindingDraft[] = [];
  for (const { cluster, members: all } of clusters) {
    const bySession = new Map<number, StoredCorrection[]>();
    for (const member of all) bySession.set(member.sessionId, [...(bySession.get(member.sessionId) ?? []), member]);
    if (bySession.size < MIN_CLUSTER_SESSIONS) continue;
    for (const [sessionId, members] of bySession) {
      findings.push({
        detector: "repeated_correction",
        sessionId,
        scopeProjectId: members[0]!.scopeProjectId,
        subject: cluster.rule,
        title: `Corrected again: ${cluster.rule}`,
        documentId: null,
        applicable: true,
        eventIds: members.map((m) => m.eventId),
        firstTs: members[0]!.ts,
        lastTs: members.at(-1)!.ts,
        data: { rules: [...new Set(members.map((m) => m.rule))] },
      });
    }
  }
  return { findings, created };
}
