import { documentLabel, fixableMembers, scopeKey, unusedSkillGroups, type CoreStatus, type DocumentUsage, type FileList, type FixProposal, type Followup, type FollowupDetail, type ScopeSummary, type SweepStats, type Tripup, type TripupDetail } from "@tripup/contracts";
import { ago, shortKey, table, tildify, truncate } from "./format.ts";

/** Human output for each kind of API data. `--json` prints the data itself. */

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

type Labels = Map<string, string>;
const label = (labels: Labels, key: string) => labels.get(key) ?? key;

export function statusText(status: CoreStatus): string {
  const { sweep, counts } = status;
  const lines = [`Tripup core ${status.version} · pid ${status.pid} · up since ${ago(status.startedAt)} · data ${tildify(status.dataDir)}`];
  if (sweep.running) lines.push(`Scan: running${sweep.progress ? ` (${sweep.progress.done}/${sweep.progress.total} files)` : ""}`);
  else if (sweep.last) lines.push(`Scan: last ${ago(sweep.last.startedAt)}, ${sweepSummary(sweep.last)}`);
  else lines.push("Scan: none yet (run tripup scan)");
  if (sweep.lastError) lines.push(`Last scan failed: ${truncate(sweep.lastError, 200)}`);
  lines.push(
    `Sessions ${counts.sessions} (${counts.sessionsPending} without a project yet) · events ${counts.events} · documents ${counts.documents} · findings ${counts.findings} · trip-ups ${counts.tripups}`,
  );
  return lines.join("\n");
}

export function sweepSummary(stats: SweepStats): string {
  const parts = [`${stats.filesIngested} of ${plural(stats.filesSeen, "file")} read`, `${plural(stats.eventsStored, "event")} stored`, `${plural(stats.sessionsDetected, "session")} detected`];
  if (stats.filesFailed) parts.push(`${plural(stats.filesFailed, "file")} failed`);
  if (stats.filesGone) parts.push(`${stats.filesGone} gone`);
  if (stats.documentsChanged) parts.push(`${plural(stats.documentsChanged, "document")} changed`);
  if (stats.sessionsClassified) parts.push(`${stats.sessionsClassified} classified (${stats.classificationsFailed} failed)`);
  return `${parts.join(", ")} in ${(stats.elapsedMs / 1000).toFixed(1)} s`;
}

export function scanText(stats: SweepStats): string {
  const lines = [`Scanned: ${sweepSummary(stats)}.`];
  for (const error of stats.errors.slice(0, 5)) lines.push(`  ${error.agent ?? "-"} ${tildify(error.path)}: ${truncate(error.message, 160)}`);
  if (stats.errors.length > 5) lines.push(`  … and ${stats.errors.length - 5} more errors (see --json)`);
  return lines.join("\n");
}

export function scopesText(scopes: ScopeSummary[]): string {
  return table(
    ["SCOPE", "NAME", "SESSIONS", "TRIP-UPS", "DOCS", "ROOT"],
    scopes.map((s) => [s.key, s.label, s.sessions, s.tripups, s.documents, s.root ? tildify(s.root) : null]),
  );
}

/** The FIX column for a trip-up with no fix: why not. */
const NO_FIX = { read_only: "read-only", manual_only: "manual", not_found: "no file" } as const;

export function tripupsText(tripups: Tripup[], labels: Labels): string {
  if (tripups.length === 0) return "No trip-ups.";
  return table(
    ["KEY", "DETECTOR", "SCOPE", "SESSIONS", "LAST SEEN", "AGENTS", "FIX", "TITLE"],
    tripups.map((t) => [
      shortKey(t.key),
      t.detector,
      truncate(label(labels, scopeKey(t.scope)), 24),
      t.sessions,
      ago(t.lastSeen),
      t.agents.join(",") || "-",
      t.applicable ? "yes" : NO_FIX[t.noFixReason ?? "read_only"],
      truncate(t.title, 80),
    ]),
  );
}

/** Single-quotes a shell word when it needs it. */
const shellWord = (word: string) => (/^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

/** How to fix a trip-up from the CLI: a roll-up of skills is fixed one member at a time. */
function fixHint(t: TripupDetail): string {
  if (!t.applicable) {
    if (t.noFixReason === "manual_only") return "Fix: none (every skill here is manual-only; agents never load them on their own)";
    if (t.noFixReason === "not_found") return "Fix: none yet (the file is not in the project's main checkout, or the next scan has not read it)";
    return "Fix: none (read-only documents or a plugin roll-up)";
  }
  const command = `tripup fix generate ${shortKey(t.key)}`;
  const first = fixableMembers(t)[0];
  if (t.fixPerMember && first !== undefined) {
    return `Fix: ${command} --member ${shellWord(first)} --wait (one skill at a time, only those agents can load; see below)`;
  }
  return `Fix: ${command} --wait`;
}

export function tripupText(t: TripupDetail, labels: Labels): string {
  const lines = [
    t.title,
    `key ${t.key} · ${t.detector} · scope ${label(labels, scopeKey(t.scope))} (${scopeKey(t.scope)})`,
    `${plural(t.sessions, "session")}, ${plural(t.findings, "finding")} · first ${ago(t.firstSeen)}, last ${ago(t.lastSeen)} · agents ${t.agents.join(", ") || "-"}`,
  ];
  if (t.document) lines.push(`${t.fileKind ? `File (${t.fileKind})` : "Document"}: ${tildify(t.document.path)}${t.document.readOnly ? " (read-only)" : ""}`);
  else if (t.fileKind) lines.push(`File (${t.fileKind}): ${tildify(t.subject)}`);
  lines.push(fixHint(t));
  lines.push("", t.explanation);
  const projects = t.projects.filter((p) => p.sessions > 0 || p.findings > 0);
  if (projects.length > 1 || (t.scope.kind === "global" && projects.length > 0)) {
    lines.push("", "Where it happens:", table(["PROJECT", "SESSIONS", "FINDINGS"], projects.map((p) => [p.name ?? "(no project)", p.sessions, p.findings])));
  }
  const list = (members: string[]) => [...members.slice(0, 20).map((m) => `  ${tildify(m)}`), ...(members.length > 20 ? [`  … ${members.length - 20} more`] : [])];
  const groups = unusedSkillGroups(t);
  if (groups.length > 0) {
    for (const group of groups) lines.push("", group.fixable ? `${group.heading}:` : group.heading, ...list(group.members));
  } else if (t.members.length > 0) lines.push("", "Members:", ...list(t.members));
  if (t.ruleLoadedIn.length > 0) {
    lines.push("", "Rule already loaded from:", ...t.ruleLoadedIn.map((r) => `  ${tildify(r.path)}:${r.line}  ${truncate(r.text, 100)}`));
  }
  if (t.blames.length > 0) {
    lines.push("", "Corrections that blamed this file (newest first):");
    for (const b of t.blames) {
      lines.push(`  ${ago(b.ts)} · ${b.agent} · session ${b.sessionId}${b.linesRead ? ` · read lines ${b.linesRead}` : ""}`);
      lines.push(`      you wrote: ${truncate(b.message.replaceAll("\n", " "), 140)}`);
      if (b.why) lines.push(`      misled by: ${truncate(b.why, 140)}`);
      lines.push(`      rule: ${truncate(b.rule, 140)}`);
    }
  }
  if (t.evidence.length > 0 && t.blames.length === 0) {
    lines.push("", "Evidence (newest first):");
    for (const e of t.evidence) {
      lines.push(`  ${ago(e.ts)} · ${e.agent} · session ${e.sessionId}: ${truncate(e.action, 140)}`);
      if (e.excerpt) lines.push(`      → ${truncate(e.excerpt, 140)}`);
    }
  }
  return lines.join("\n");
}

export function usageText(usage: DocumentUsage[], labels: Labels): string {
  if (usage.length === 0) return "No documents.";
  return table(
    ["TOUCHES", "READS", "SESSIONS", "LAST", "BY AGENT", "SCOPE", "DOCUMENT"],
    usage.map((u) => [
      u.touches,
      u.reads,
      u.sessions,
      ago(u.lastTouched),
      Object.entries(u.byAgent).map(([agent, n]) => `${agent} ${n}`).join(", ") || "-",
      truncate(label(labels, scopeKey(u.document.scope)), 20),
      documentLabel(u.document),
    ]),
  );
}

export function filesText({ files, total }: FileList): string {
  if (files.length === 0) return "No files: agents have not read or edited files in this project yet.";
  const listed = table(
    ["BLAMED", "TOUCHES", "READS", "EDITS", "SESSIONS", "LAST", "BY AGENT", "KIND", "FILE"],
    files.map((f) => [
      f.blamed || "-",
      f.touches,
      f.reads,
      f.edits,
      f.sessions,
      ago(f.lastTouched),
      Object.entries(f.byAgent).map(([agent, n]) => `${agent} ${n}`).join(", ") || "-",
      f.kind,
      f.tripupKey ? `${f.relPath}  (trip-up ${shortKey(f.tripupKey)})` : f.relPath,
    ]),
  );
  return total > files.length ? `${listed}\nShowing the ${files.length} most touched of ${total} files.` : listed;
}

export function fixText(fix: FixProposal): string {
  const lines = [
    `Fix #${fix.id} · ${fix.status}${fix.kind ? ` · ${fix.kind}` : ""} · ${fix.provider}${fix.model ? ` (${fix.model})` : ""} · trip-up ${shortKey(fix.tripupKey)}${fix.escalatedFrom ? ` · escalates #${fix.escalatedFrom}` : ""}`,
  ];
  if (fix.summary) lines.push(`Summary: ${fix.summary}`);
  if (fix.rationale) lines.push(`Why: ${fix.rationale}`);
  if (fix.error) lines.push(`Error: ${fix.error}`);
  if (fix.appliedAt) lines.push(`Applied ${ago(fix.appliedAt)}${fix.revertedAt ? `, reverted ${ago(fix.revertedAt)}` : ""}`);
  for (const change of fix.changes) lines.push("", `${change.newFile ? "New file" : "Edit"}: ${tildify(change.path)}`, change.diff.trimEnd());
  if (fix.status === "ready" || fix.status === "reverted") {
    lines.push("", fix.applicable ? `Apply with: tripup fix apply ${fix.id}` : "Shown as text only: install it by hand.");
  }
  return lines.join("\n");
}

export function fixesListText(fixes: FixProposal[]): string {
  return table(
    ["ID", "STATUS", "KIND", "PROVIDER", "CREATED", "SUMMARY"],
    fixes.map((f) => [f.id, f.status, f.kind, f.provider, ago(f.createdAt), truncate(f.summary ?? f.error ?? "", 80)]),
  );
}

const verdictOf = (f: Followup) => f.verdict ?? `recurred ${f.recurrences ?? 0}×`;

export function followupsText(followups: Followup[], labels: Labels): string {
  if (followups.length === 0) return "No applied fixes to follow up.";
  return table(
    ["FIX", "VERDICT", "DETECTOR", "KIND", "SCOPE", "APPLIED", "AFTER", "BASELINE", "TITLE"],
    followups.map((f) => [
      f.proposalId,
      verdictOf(f),
      f.detector,
      f.kind,
      truncate(label(labels, scopeKey(f.scope)), 20),
      `${ago(f.appliedAt)}${f.revertedAt ? " (reverted)" : ""}`,
      `${f.counts.tripped}/${f.counts.eligible}`,
      `${f.counts.baselineTripped}/${f.counts.baselineEligible}`,
      truncate(f.title, 60),
    ]),
  );
}

export function followupText(f: FollowupDetail, labels: Labels): string {
  const rate = (k: number, n: number) => (n === 0 ? "-" : `${k}/${n} (${Math.round((100 * k) / n)}%)`);
  const squares = (phase: "baseline" | "after") =>
    f.sessions
      .filter((s) => s.phase === phase)
      .map((s) => (s.tripped ? "■" : "□"))
      .join("") || "-";
  const lines = [
    `Fix #${f.proposalId} · ${verdictOf(f)} · ${f.kind} · ${f.title}`,
    `trip-up ${shortKey(f.tripupKey)} · ${f.detector} · scope ${label(labels, scopeKey(f.scope))} · applied ${ago(f.appliedAt)}${f.revertedAt ? `, reverted ${ago(f.revertedAt)}` : ""}`,
    `Before: ${rate(f.counts.baselineTripped, f.counts.baselineEligible)} tripped   ${squares("baseline")}`,
    `After:  ${rate(f.counts.tripped, f.counts.eligible)} tripped   ${squares("after")}   (${f.counts.inScope} sessions in scope)`,
  ];
  if (f.verdict === "not_merged") lines.push("No session has the fix yet: commit and merge it.");
  if (f.nextRung) lines.push(`Next rung: ${f.nextRung}. Try: tripup fix generate ${shortKey(f.tripupKey)} --escalate-from ${f.proposalId} --wait`);
  return lines.join("\n");
}
