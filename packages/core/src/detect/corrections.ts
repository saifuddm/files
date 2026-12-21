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
  /\b(no|nope|don'?t|do not|doesn'?t|does not|isn'?t|is not|aren'?t|stop|instead|wrong|incorrect|outdated|stale|actually|should be|not what|i said|i told you|told you|again|never|always|should(?:n'?t| not)? have|why did you|you forgot|you didn'?t|you missed|not supposed|revert|undo|we use|use \S+ not|rather than)\b/i;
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
      /**
       * The file that led the agent wrong (`f3`), the exact text in it that did (copied from the lines
       * shown), and why; all null when no listed file is at fault.
       */
      source: z.strictObject({ fileId: z.string().nullable(), quote: z.string().nullable(), why: z.string().nullable() }),
    }),
  ),
});
export type ClassifyOutput = z.infer<typeof ClassifyOutput>;

/** A file the agent read that a correction may blame: a project file by its path, or a global catalog document. */
export interface FileRef {
  /** How the prompt and the app show it: project-relative, or `~/…` for a global document. */
  label: string;
  /** Project files: relative to the project root. */
  relPath: string | null;
  /** Global catalog documents. */
  documentId: number | null;
}

export interface CandidateFile extends FileRef {
  /** The last read's line range; both null for the whole file, a tail read, or an unknown range. */
  startLine: number | null;
  endLine: number | null;
  /** A tail read: the last N lines. */
  fromEnd: number | null;
  /** The read's range is not known (for example piped through other commands): no lines are shown. */
  rangeUnknown: boolean;
  /** An instruction file the agent loads at session start (AGENTS.md, CLAUDE.md), not a read in the log. */
  loaded: boolean;
}

export interface CandidateMessage {
  /** The message's dedupe key, stable across re-ingest. */
  key: string;
  text: string;
  /** The agent's actions just before the message, one line each. */
  actions: string[];
  /** Instruction files loaded at session start, then the files read since the last compaction, newest last. */
  files: CandidateFile[];
}

/** Which file an event names: the project file or global document, or null when it cannot be blamed. */
export type FileOfEvent = (event: DetectEvent) => FileRef | null;

const MAX_FILES_PER_MESSAGE = 12;

/**
 * User messages worth classifying, each with the agent's actions just before it and the files it
 * may blame: the instruction files loaded at session start (`loaded`), then the files read since the
 * last compaction, newest last (a file read again moves to the end with its latest range). Events
 * are taken in time order, so a subagent's reads land before the message that follows them. A file
 * the session edited before the message is not listed: the agent's own code did not mislead it.
 */
export function correctionCandidates(
  events: Array<DetectEvent & { dedupeKey: string | null }>,
  fileOf: FileOfEvent = () => null,
  loaded: FileRef[] = [],
): CandidateMessage[] {
  const candidates: CandidateMessage[] = [];
  const recent: string[] = [];
  const read = new Map<string, CandidateFile>();
  const edited = new Set<string>();
  const ordered = [...events].sort((a, b) => a.ts.localeCompare(b.ts) || a.id - b.id);
  for (const event of ordered) {
    if (event.kind === "compaction") {
      read.clear();
      continue;
    }
    if (event.kind === "user_message") {
      const text = String(event.data.text ?? "");
      if (event.dedupeKey && isCorrectionCandidate(text)) {
        const files = [
          ...loaded.filter((file) => !edited.has(file.label)).map((file) => ({ ...file, startLine: null, endLine: null, fromEnd: null, rangeUnknown: false, loaded: true })),
          ...[...read.values()].filter((file) => !edited.has(file.label) && !loaded.some((l) => l.label === file.label)).slice(-MAX_FILES_PER_MESSAGE),
        ];
        candidates.push({ key: event.dedupeKey, text: text.slice(0, MAX_MESSAGE_CHARS), actions: recent.slice(-ACTIONS_BEFORE), files });
      }
      recent.length = 0;
      continue;
    }
    const action = describeAction(event);
    if (action) recent.push(action);
    if (event.kind === "edit") {
      const file = fileOf(event);
      if (file) edited.add(file.label);
      continue;
    }
    const readsFile = (event.kind === "read" && event.evidence !== "missing" && event.evidence !== "error") || event.kind === "skill_load";
    const file = readsFile ? fileOf(event) : null;
    if (file) {
      read.delete(file.label);
      const whole = event.kind === "skill_load" || event.data.whole === true;
      const fromEnd = !whole && typeof event.data.fromEnd === "number" ? event.data.fromEnd : null;
      const startLine = whole || fromEnd !== null ? null : event.startLine;
      read.set(file.label, {
        ...file,
        startLine,
        endLine: startLine === null ? null : event.endLine,
        fromEnd,
        rangeUnknown: !whole && fromEnd === null && startLine === null,
        loaded: false,
      });
    }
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
export const CLASSIFY_PROMPT_SHAPE = "detect/2";

/** Total characters of file lines shown per prompt. */
const SNIPPET_TOTAL_CHARS = 24_000;

/**
 * The numbered lines of a file to show for one message (`12| text`), chosen from the file as it is on
 * disk now, or null when it cannot be shown (unreadable, large, binary, or not blamable).
 */
export type ReadSnippet = (file: CandidateFile, message: string) => string[] | null;

/** The files of all candidates, one id each (f1, f2, …), by label in order of first appearance. */
function fileIds(candidates: CandidateMessage[]): Map<string, string> {
  const ids = new Map<string, string>();
  for (const candidate of candidates) for (const file of candidate.files) if (!ids.has(file.label)) ids.set(file.label, `f${ids.size + 1}`);
  return ids;
}

const rangeText = (file: CandidateFile) =>
  file.loaded
    ? "loaded at session start"
    : file.rangeUnknown
      ? "lines read unknown"
      : file.fromEnd !== null
        ? `last ${file.fromEnd} lines`
        : file.startLine === null
          ? "whole file"
          : `lines ${file.startLine}-${file.endLine ?? "end"}`;

/** A classification request: the prompt, and the lines shown per (message, file), which a quote must come from. */
export interface ClassifyRequest {
  prompt: string;
  /** `${messageIndex}:${label}` → the lines shown for that file under that message (line numbers stripped). */
  shown: Map<string, string[]>;
}

const stripNumber = (line: string) => line.replace(/^\s*\d+\|\s?/, "");

/**
 * The prompt for one session's classification. Message IDs are positions, mapped back to keys; file
 * IDs name the files listed under each message, so the model can only blame a file the agent had.
 */
export function classifyRequest(candidates: CandidateMessage[], snippet: ReadSnippet = () => null): ClassifyRequest {
  const ids = fileIds(candidates);
  const shown = new Map<string, string[]>();
  let budget = SNIPPET_TOTAL_CHARS;
  const messages = candidates
    .map((candidate, i) => {
      const fileLines = candidate.files.flatMap((file) => {
        const head = `- ${ids.get(file.label)}: ${file.label} (${rangeText(file)})`;
        // Whole lines while they fit in what is left of the budget.
        const lines: string[] = [];
        for (const line of budget > 0 ? (snippet(file, candidate.text) ?? []) : []) {
          if (line.length + 1 > budget) break;
          budget -= line.length + 1;
          lines.push(line);
        }
        if (lines.length === 0) return [head];
        shown.set(`${i}:${file.label}`, lines.map(stripNumber));
        return [head, ...lines.map((line) => `    ${line}`)];
      });
      return [
        `<message id="m${i + 1}">`,
        "Agent actions just before:",
        ...(candidate.actions.length ? candidate.actions.map((a) => `- ${a}`) : ["- (none)"]),
        "Files the agent had (with the lines of each most related to the message, as the file is on disk now):",
        ...(fileLines.length ? fileLines : ["- (none)"]),
        "User wrote:",
        candidate.text,
        "</message>",
      ].join("\n");
    })
    .join("\n\n");
  const prompt = `You review messages a developer typed to a coding agent. Find the messages that correct the agent: the developer tells it that something it did, said, or was about to do is wrong, and states (or implies) what is right instead.

Count corrections of how the agent works (its process, tools, commands, communication, scope, this repository's conventions) and corrections of what it got wrong about the codebase (how some code, test, config, or document actually behaves or what it says). Leave out new requirements, product, design, and spec decisions the developer makes while discussing a feature (for example "the free plan allows three projects" or "cache this per user"): those are new decisions, not corrections of a mistake. When unsure, leave the message out.

For each correction, write the rule the agent should follow from now on as one short imperative sentence that would make sense in an AGENTS.md file (for example "Use pnpm, not npm, in this repository." or "parseConfig returns undefined for a missing file; do not expect it to throw."). Leave out one-off requests, new tasks, questions, and approvals. appliesTo names the tool or command the rule governs (tool: "shell", "edit", "git", a CLI name, or null) and a short pattern it applies to (for example "npm install", or null).

source blames the file whose content led the agent to the mistake, only when the lines shown for it prove it: the file states or shows something wrong, stale, ambiguous, or misleading that the agent followed (an outdated doc or README, a misleading comment, docstring, name, or example, a test that encodes the wrong behavior, config that says otherwise, or an instruction or skill that points the wrong way). fileId is one of the ids listed under that message. quote copies, exactly and from one shown line, the text that misled the agent (without the line number); a blame whose quote is not in the shown lines is discarded. why says in one sentence how that text misled the agent. Set all three to null when no shown line is at fault: the agent ignored what it read, guessed, or nothing shown covers this. Do not blame a file for its name or path alone.

Return {"corrections": []} when none of the messages is a correction.

${messages}`;
  return { prompt, shown };
}

/** The prompt alone, for previews. */
export function classifyPrompt(candidates: CandidateMessage[], snippet?: ReadSnippet): string {
  return classifyRequest(candidates, snippet).prompt;
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim();
/** A quote shorter than this proves nothing (a lone word matches anywhere). */
const MIN_QUOTE_CHARS = 8;

/**
 * Maps the provider's message and file IDs back to message keys and files. Drops unknown messages; a
 * source counts only when its file was listed under that message and its quote (whitespace
 * normalized, at least 8 characters) occurs in one of the lines shown for that file there.
 */
export function correctionsFromOutput(output: ClassifyOutput, candidates: CandidateMessage[], shown: Map<string, string[]> = new Map()) {
  const ids = fileIds(candidates);
  return output.corrections.flatMap((correction) => {
    const index = Number(/^m(\d+)$/.exec(correction.messageId.trim())?.[1]) - 1;
    const candidate = candidates[index];
    const rule = correction.rule.trim();
    if (!candidate || !rule) return [];
    const fileId = correction.source.fileId?.trim() ?? null;
    const file = fileId ? (candidate.files.find((f) => ids.get(f.label) === fileId) ?? null) : null;
    const quote = squash(correction.source.quote ?? "");
    const lines = file ? shown.get(`${index}:${file.label}`) : undefined;
    // From one shown line: shown windows are not contiguous, so text spanning two lines may be stitched from different places.
    const proven = file !== null && lines !== undefined && quote.length >= MIN_QUOTE_CHARS && lines.some((line) => squash(line).includes(quote));
    const source = proven ? file : null;
    return [
      {
        messageKey: candidate.key,
        rule,
        tool: correction.appliesTo.tool,
        pattern: correction.appliesTo.pattern,
        source,
        quote: source ? quote : null,
        why: source ? correction.source.why?.trim() || null : null,
      },
    ];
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

// ---------------------------------------------------------------------------------------------
// misled_by_file

/** A correction whose classifier named the file that misled the agent. */
export interface BlamedCorrection {
  sessionId: number;
  eventId: number;
  ts: string;
  rule: string;
  why: string | null;
  /** The blamed file's scope: its project, or null for a global document. */
  scopeProjectId: number | null;
  /** Project-relative path, or a global document's path. */
  subject: string;
  /** How the file is shown. */
  label: string;
  documentId: number | null;
  /** The file is a writable catalog document, so a fix can change it. */
  applicable: boolean;
}

/** One finding per (session, blamed file); one correction is enough for a trip-up. */
export function misledByFileFindings(blamed: BlamedCorrection[]): FindingDraft[] {
  const findings = new Map<string, FindingDraft & { data: { rules: string[]; whys: string[] } }>();
  for (const correction of [...blamed].sort((a, b) => a.ts.localeCompare(b.ts) || a.eventId - b.eventId)) {
    const key = `${correction.scopeProjectId ?? "global"}\0${correction.subject}\0${correction.sessionId}`;
    const existing = findings.get(key);
    if (existing) {
      if (!existing.eventIds.includes(correction.eventId)) existing.eventIds.push(correction.eventId);
      existing.lastTs = correction.ts;
      if (!existing.data.rules.includes(correction.rule)) existing.data.rules.push(correction.rule);
      if (correction.why && !existing.data.whys.includes(correction.why)) existing.data.whys.push(correction.why);
      continue;
    }
    findings.set(key, {
      detector: "misled_by_file",
      sessionId: correction.sessionId,
      scopeProjectId: correction.scopeProjectId,
      subject: correction.subject,
      title: `Agents were corrected after reading ${correction.label}`,
      documentId: correction.documentId,
      applicable: correction.applicable,
      eventIds: [correction.eventId],
      firstTs: correction.ts,
      lastTs: correction.ts,
      data: { rules: [correction.rule], whys: correction.why ? [correction.why] : [] },
    });
  }
  return [...findings.values()];
}
