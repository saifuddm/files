import { join } from "node:path";
import {
  FixProposalOutput,
  FixProviderOutput,
  parseScopeKey,
  scopeKey,
  type Ack,
  type CoreEvent,
  type DetectStatus,
  type FixChangeView,
  type FixKind,
  type FixProposal,
  type FixStatus,
  type PromptPreview,
  type ProviderId,
  type ProviderRole,
  type Scope,
  type TripupDetail,
  UNUSED_SKILL_GROUPS,
} from "@tripup/contracts";
import { acknowledge, isAcknowledged, PROMPT_SHAPES } from "../acks.ts";
import { transaction, type Db } from "../db/open.ts";
import { detectPromptSample } from "../detect/run.ts";
import { CoreError } from "../errors.ts";
import { generateJson, ProviderError } from "../providers/index.ts";
import type { ResolvedChoice, SettingsStore } from "../settings.ts";
import { getTripup, tripupForMember } from "../tripups/query.ts";
import { applyChanges, fileStates, keepsOf, plannedFiles, restoreBase, revertChanges, FixWriteFailed, type AppliedFile, type WriteFile } from "./apply.ts";
import { unifiedDiff } from "./diff.ts";
import { fixPrompt, promptContext } from "./prompt.ts";
import { describeTextOnly, FixRejected, isApplicableKind, normalizeProviderOutput, planChanges, type PlannedChange } from "./targets.ts";

/**
 * Fix proposals (docs/ARCHITECTURE.md, Fixes): generation with the `fix` provider, validation,
 * apply, and revert. Generation state lives on the proposal row (generating, ready, failed + error).
 * Apply and revert are journaled in `fix_journal` before any file is touched and recorded in
 * `applies` after; a journal entry still pending at startup (the core stopped, or the final commit
 * failed) is reconciled against the files on disk.
 */

export interface FixServiceOptions {
  db: Db;
  dataDir: string;
  settings: SettingsStore;
  emit(event: CoreEvent): void;
  /** Called after a file changed on disk, so the catalog picks it up. */
  filesChanged(): void;
  /** Test seam for apply/revert writes. */
  write?: WriteFile;
}

interface ProposalRow {
  id: number;
  tripup_key: string;
  detector: FixProposal["detector"];
  scope_project_id: number | null;
  subject: string;
  status: FixStatus;
  error: string | null;
  provider: FixProposal["provider"];
  model: string | null;
  kind: FixKind | null;
  summary: string | null;
  rationale: string | null;
  changes: string | null;
  base_hashes: string | null;
  diffs: string | null;
  raw_output: string | null;
  escalated_from: number | null;
  member: string | null;
  created_at: string;
  updated_at: string;
  applied_at: string | null;
  reverted_at: string | null;
}

interface JournalRow {
  id: number;
  proposal_id: number;
  action: "apply" | "revert";
  apply_id: number | null;
  files: string;
}

const PROPOSAL_SELECT = `SELECT p.*,
  (SELECT a.applied_at FROM applies a WHERE a.proposal_id = p.id ORDER BY a.id DESC LIMIT 1) AS applied_at,
  (SELECT a.reverted_at FROM applies a WHERE a.proposal_id = p.id ORDER BY a.id DESC LIMIT 1) AS reverted_at
  FROM fix_proposals p`;

/** A misled_by_file proposal's own blamed file, the one repository file it may change. */
const blamedRelOf = (row: { detector: string; scope_project_id: number | null; subject: string }) =>
  row.detector === "misled_by_file" && row.scope_project_id !== null ? row.subject : null;

const scopeOfRow = (projectId: number | null): Scope => (projectId === null ? { kind: "global" } : { kind: "project", projectId });

export class FixService {
  private readonly options: FixServiceOptions;
  private readonly db: Db;
  /** Generations in flight, cancelled and awaited by close() before the database closes. */
  private readonly running = new Map<Promise<void>, AbortController>();
  /** The provider and prompt shape last shown per (role, scope): an acknowledgement must match it. */
  private readonly shown = new Map<string, { provider: ProviderId; shape: string }>();
  private closed = false;

  constructor(options: FixServiceOptions) {
    this.options = options;
    this.db = options.db;
  }

  /** Proposals left `generating` by a core that stopped are failed, so they can be generated again. */
  failInterrupted() {
    this.db.prepare("UPDATE fix_proposals SET status = 'failed', error = 'interrupted: the core stopped while generating', updated_at = ? WHERE status = 'generating'").run(now());
  }

  /** Cancels running generations (their provider processes are killed) and waits for them to record it. */
  async close() {
    this.closed = true;
    for (const controller of this.running.values()) controller.abort();
    await Promise.all(this.running.keys());
  }

  list(tripupKey: string | null): FixProposal[] {
    const rows = this.db.prepare(`${PROPOSAL_SELECT} ${tripupKey ? "WHERE p.tripup_key = ?" : ""} ORDER BY p.id DESC`).all(...(tripupKey ? [tripupKey] : [])) as unknown as ProposalRow[];
    return rows.map(toProposal);
  }

  get(id: number): FixProposal {
    return toProposal(this.row(id));
  }

  async fixPromptPreview(key: string, escalateFrom: number | null, member: string | null = null): Promise<PromptPreview> {
    const { tripup, prompt } = this.buildPrompt(key, escalateFrom, member);
    return this.preview("fix", tripup.scope, prompt);
  }

  async detectPromptPreview(scopeText: string): Promise<PromptPreview> {
    const scope = parseScopeKey(scopeText);
    if (!scope || scope.kind !== "project") throw new CoreError("bad_request", "repeated_correction runs per project: pass scope=project:<id>");
    const prompt = detectPromptSample(this.db, scope.projectId) ?? "(No session in this project has a message that looks like a correction yet, so there is nothing to send.)";
    return this.preview("detect", scope, prompt);
  }

  /** Which projects repeated-correction detection skips until their detect prompt is acknowledged (detect/run.ts). */
  async detectStatus(): Promise<DetectStatus> {
    const choice = await this.options.settings.resolve("detect");
    if (!choice) return { provider: null, local: false, waiting: [] };
    if (choice.local) return { provider: choice.provider.id, local: true, waiting: [] };
    const projects = this.db.prepare("SELECT id FROM projects ORDER BY id").all() as Array<{ id: number }>;
    const waiting = projects.map((p) => scopeKey({ kind: "project", projectId: p.id })).filter((key) => !isAcknowledged(this.db, "detect", key, choice.provider.id));
    return { provider: choice.provider.id, local: false, waiting };
  }

  /**
   * Records that prompts of a role may go to the provider for a scope. The acknowledgement binds to
   * what the user was shown: the provider and prompt shape of the last preview for this role and
   * scope (and, when the request names them, those too). A provider that changed since is refused.
   */
  async acknowledge(role: ProviderRole, scopeText: string, seen: { provider?: ProviderId | null; shape?: string } = {}): Promise<Ack> {
    const scope = parseScopeKey(scopeText);
    if (!scope) throw new CoreError("bad_request", `bad scope ${JSON.stringify(scopeText)}: use global or project:<id>`);
    const key = scopeKey(scope);
    const choice = await this.options.settings.resolve(role);
    if (!choice) throw new CoreError("bad_request", `no ${role} provider is set`);
    const shown = this.shown.get(`${role}\0${key}`);
    if (!shown) throw new CoreError("conflict", `show the ${role} prompt for ${key} first (GET ${role === "fix" ? "/v1/tripups/:key/fix-prompt" : "/v1/detect-prompt"})`);
    const current = { provider: choice.provider.id, shape: PROMPT_SHAPES[role] };
    const mismatch =
      shown.provider !== current.provider || shown.shape !== current.shape || (seen.provider != null && seen.provider !== current.provider) || (seen.shape !== undefined && seen.shape !== current.shape);
    if (mismatch) throw new CoreError("conflict", `the ${role} provider or prompt changed since it was shown (now ${current.provider}); show the prompt again`);
    const at = now();
    acknowledge(this.db, role, key, choice.provider.id, at);
    return { role, scope: key, provider: choice.provider.id, acknowledgedAt: at };
  }

  /** Starts generating a fix; resolves with the `generating` proposal. Progress arrives as `fix_updated` events. */
  async generate(key: string, escalateFrom: number | null, member: string | null = null): Promise<FixProposal> {
    if (this.closed) throw new CoreError("core_unavailable", "the core is stopping");
    const { tripup, prompt, previous } = this.buildPrompt(key, escalateFrom, member);
    if (!tripup.applicable) throw new CoreError("conflict", "this trip-up is about read-only documents or a plugin roll-up; it has no fix to apply");
    const choice = await this.options.settings.resolve("fix");
    if (!choice) throw new CoreError("bad_request", "no fix provider is set and none is signed in (claude or codex)");
    if (!choice.local && !isAcknowledged(this.db, "fix", scopeKey(tripup.scope), choice.provider.id)) {
      throw new CoreError("ack_required", `show the prompt (GET fix-prompt) and acknowledge sending it to ${choice.provider.id} for ${scopeKey(tripup.scope)} first`);
    }
    if (this.db.prepare("SELECT 1 FROM fix_proposals WHERE tripup_key = ? AND member IS ? AND status = 'generating'").get(key, member)) {
      throw new CoreError("conflict", "a fix for this trip-up is already being generated");
    }
    const at = now();
    const { id } = this.db
      .prepare(
        `INSERT INTO fix_proposals (tripup_key, detector, scope_project_id, subject, member, document_id, title, status, provider, model, prompt, escalated_from, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'generating', ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        key,
        tripup.detector,
        tripup.scope.kind === "global" ? null : tripup.scope.projectId,
        tripup.subject,
        member,
        tripup.document?.id ?? null,
        tripup.title,
        choice.provider.id,
        choice.model,
        prompt,
        previous?.id ?? null,
        at,
        at,
      ) as { id: number };
    this.emitUpdate(id);
    const controller = new AbortController();
    const blamedRel = tripup.detector === "misled_by_file" && tripup.scope.kind === "project" ? tripup.subject : null;
    const run = this.runGeneration(id, tripup.scope, blamedRel, prompt, choice, controller.signal).finally(() => this.running.delete(run));
    this.running.set(run, controller);
    return this.get(id);
  }

  private async runGeneration(id: number, scope: Scope, blamedRel: string | null, prompt: string, choice: ResolvedChoice, signal: AbortSignal) {
    let raw: string | null = null;
    try {
      const effort = (await this.options.settings.get()).effort;
      const reply = await generateJson(choice.provider, { prompt, schema: FixProviderOutput, model: choice.model, effort, role: "fix", signal });
      raw = reply.raw;
      const output = FixProposalOutput.parse(normalizeProviderOutput(reply.value));
      const planned = isApplicableKind(output.kind) ? planChanges(this.db, scope, output, blamedRel) : describeTextOnly(output);
      this.db
        .prepare(
          `UPDATE fix_proposals SET status = 'ready', error = NULL, kind = ?, summary = ?, rationale = ?, changes = ?, base_hashes = ?, diffs = ?, raw_output = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(output.kind, output.summary, output.rationale, JSON.stringify(output), JSON.stringify(baseHashes(planned)), JSON.stringify(diffsOf(planned)), now(), id);
    } catch (error) {
      if (error instanceof ProviderError) raw = error.raw;
      const message = signal.aborted ? "interrupted: the core stopped while generating" : (error as Error).message.slice(0, 2000);
      this.db.prepare("UPDATE fix_proposals SET status = 'failed', error = ?, raw_output = ?, updated_at = ? WHERE id = ?").run(message, raw?.slice(0, 100_000) ?? null, now(), id);
    }
    this.emitUpdate(id);
  }

  /**
   * Applies a ready (or reverted) proposal. Every target must still be the file the proposal was
   * generated against (same realpath, same bytes). The journal row is committed before any file is
   * written; backups are written and verified, then the files; the apply is recorded last.
   */
  apply(id: number): FixProposal {
    const row = this.row(id);
    if (row.status !== "ready" && row.status !== "reverted") throw new CoreError("conflict", `proposal ${id} is ${row.status}; only a ready or reverted proposal can be applied`);
    if (!row.kind || !isApplicableKind(row.kind)) throw new CoreError("conflict", `${row.kind ?? "this"} fixes are shown as text only; install them by hand`);
    const output = FixProposalOutput.parse(JSON.parse(row.changes!));
    const base = JSON.parse(row.base_hashes!) as Record<string, string | null>;
    let planned: PlannedChange[];
    try {
      planned = planChanges(this.db, scopeOfRow(row.scope_project_id), output, blamedRelOf(row));
      checkAgainstBase(planned, base);
    } catch (error) {
      throw asConflict(error);
    }
    // planChanges keeps the order of the proposal's changes.
    const files = plannedFiles(planned).map((file, i) => ({ ...file, keeps: keepsOf(output.changes[i]!) }));
    const journal = this.journal(id, "apply", null, files);
    try {
      applyChanges(planned, files, this.backupsDir(), this.options.write);
    } catch (error) {
      this.journalFailed(journal, error);
      throw asConflict(error);
    }
    const at = now();
    transaction(this.db, () => this.recordApply(id, journal, files, at));
    this.options.filesChanged();
    this.emitUpdate(id);
    return this.get(id);
  }

  /** Reverts the latest apply: every file must still hold what apply wrote, and its backup must verify. */
  revert(id: number): FixProposal {
    const row = this.row(id);
    const apply = this.db.prepare("SELECT id, files FROM applies WHERE proposal_id = ? AND reverted_at IS NULL ORDER BY id DESC LIMIT 1").get(id) as
      | { id: number; files: string }
      | undefined;
    if (row.status !== "applied" || !apply) throw new CoreError("conflict", `proposal ${id} is ${row.status}; only an applied proposal can be reverted`);
    const files = JSON.parse(apply.files) as AppliedFile[];
    if (this.pendingJournal(id)) throw new CoreError("conflict", `proposal ${id} has an apply or revert in progress`);
    const journal = this.journal(id, "revert", apply.id, files);
    try {
      revertChanges(files, this.backupsDir(), this.options.write);
    } catch (error) {
      this.journalFailed(journal, error);
      throw asConflict(error);
    }
    const at = now();
    transaction(this.db, () => this.recordRevert(id, journal, apply.id, at));
    this.options.filesChanged();
    this.emitUpdate(id);
    return this.get(id);
  }

  /**
   * Startup: settles every journal entry left pending. An apply whose files all hold the applied
   * content is recorded; otherwise files holding the applied content go back to their verified
   * backups. A revert finishes putting files back to their base. Files holding anything else (a
   * later edit) are never overwritten and are reported on the proposal's error as not restored.
   */
  reconcile() {
    const pending = this.db.prepare("SELECT id, proposal_id, action, apply_id, files FROM fix_journal WHERE state = 'pending' ORDER BY id").all() as unknown as JournalRow[];
    for (const entry of pending) {
      try {
        this.reconcileEntry(entry);
      } catch {
        // Still pending (the database was busy): tried again at the next start.
      }
    }
  }

  private reconcileEntry(entry: JournalRow) {
    const files = JSON.parse(entry.files) as AppliedFile[];
    const at = now();
    if (entry.action === "apply" && fileStates(files).every((state) => state === "applied")) {
      transaction(this.db, () => this.recordApply(entry.proposal_id, entry.id, files, at));
    } else {
      const unrestored = restoreBase(files, this.backupsDir(), this.options.write);
      if (entry.action === "revert" && unrestored.length === 0) {
        transaction(this.db, () => this.recordRevert(entry.proposal_id, entry.id, entry.apply_id!, at));
      } else {
        const what = entry.action === "apply" ? "applying; the apply was undone" : "reverting";
        const message = `interrupted: the core stopped while ${what}${unrestored.length > 0 ? `; NOT restored (changed since, or the restore failed): ${unrestored.join(", ")}` : ""}`;
        transaction(this.db, () => {
          this.db.prepare("UPDATE fix_journal SET state = 'failed', finished_at = ?, error = ?, unrestored = ? WHERE id = ?").run(at, message, JSON.stringify(unrestored), entry.id);
          this.db.prepare("UPDATE fix_proposals SET error = ?, updated_at = ? WHERE id = ?").run(message, at, entry.proposal_id);
        });
      }
    }
    this.options.filesChanged();
    this.emitUpdate(entry.proposal_id);
  }

  private recordApply(proposalId: number, journalId: number, files: AppliedFile[], at: string) {
    const { id: applyId } = this.db.prepare("INSERT INTO applies (proposal_id, applied_at, files) VALUES (?, ?, ?) RETURNING id").get(proposalId, at, JSON.stringify(files)) as { id: number };
    const version = this.db.prepare("INSERT OR IGNORE INTO fix_versions (apply_id, path, hash) VALUES (?, ?, ?)");
    for (const file of files) version.run(applyId, file.path, file.appliedHash);
    this.db.prepare("UPDATE fix_proposals SET status = 'applied', error = NULL, updated_at = ? WHERE id = ?").run(at, proposalId);
    this.db.prepare("UPDATE fix_journal SET state = 'done', apply_id = ?, finished_at = ? WHERE id = ?").run(applyId, at, journalId);
  }

  private recordRevert(proposalId: number, journalId: number, applyId: number, at: string) {
    this.db.prepare("UPDATE applies SET reverted_at = ? WHERE id = ?").run(at, applyId);
    this.db.prepare("UPDATE fix_proposals SET status = 'reverted', error = NULL, updated_at = ? WHERE id = ?").run(at, proposalId);
    this.db.prepare("UPDATE fix_journal SET state = 'done', finished_at = ? WHERE id = ?").run(at, journalId);
  }

  /** Commits a pending journal entry; throws (before any file is touched) when the database refuses. */
  private journal(proposalId: number, action: "apply" | "revert", applyId: number | null, files: AppliedFile[]): number {
    return transaction(this.db, () => {
      if (this.pendingJournal(proposalId)) throw new CoreError("conflict", `proposal ${proposalId} has an apply or revert in progress`);
      return (
        this.db
          .prepare("INSERT INTO fix_journal (proposal_id, action, apply_id, state, files, started_at) VALUES (?, ?, ?, 'pending', ?, ?) RETURNING id")
          .get(proposalId, action, applyId, JSON.stringify(files), now()) as { id: number }
      ).id;
    });
  }

  private pendingJournal(proposalId: number): boolean {
    return this.db.prepare("SELECT 1 FROM fix_journal WHERE proposal_id = ? AND state = 'pending'").get(proposalId) !== undefined;
  }

  /** A write that failed (and was undone as far as possible): the journal says so. If even that fails, startup reconciles it. */
  private journalFailed(journalId: number, error: unknown) {
    const unrestored = error instanceof FixWriteFailed ? error.unrestored : [];
    try {
      this.db
        .prepare("UPDATE fix_journal SET state = 'failed', finished_at = ?, error = ?, unrestored = ? WHERE id = ?")
        .run(now(), (error as Error).message.slice(0, 2000), JSON.stringify(unrestored), journalId);
    } catch {
      // Left pending: reconcile() settles it at the next start.
    }
  }

  private buildPrompt(key: string, escalateFrom: number | null, member: string | null) {
    let tripup: TripupDetail | null = getTripup(this.db, key);
    if (!tripup) throw new CoreError("not_found", `no trip-up ${key}`);
    if (member !== null && tripup.manualOnlyMembers.includes(member)) {
      throw new CoreError("bad_request", `${member} is manual-only, so there is no fix for it. ${UNUSED_SKILL_GROUPS.manualOnly}`);
    }
    if (member === null && tripup.detector === "unused_skill" && !tripup.applicable && tripup.manualOnlyMembers.length > 0) {
      throw new CoreError("bad_request", `every skill in trip-up ${key} is manual-only, so there is nothing to fix. ${UNUSED_SKILL_GROUPS.manualOnly}`);
    }
    if (member !== null) {
      tripup = tripupForMember(this.db, tripup, member);
      if (!tripup) throw new CoreError("bad_request", `${JSON.stringify(member)} is not a member of trip-up ${key} that can be fixed on its own`);
    } else if (tripup.fixPerMember) {
      throw new CoreError("bad_request", `trip-up ${key} rolls up ${tripup.members.length} skills: fix one member at a time (member = one of its members)`);
    }
    let previous: { id: number; kind: FixKind; summary: string | null } | null = null;
    if (escalateFrom !== null) {
      const row = this.row(escalateFrom);
      if (row.tripup_key !== key || row.member !== member || !row.kind) throw new CoreError("bad_request", `proposal ${escalateFrom} is not a generated fix for this trip-up`);
      previous = { id: row.id, kind: row.kind, summary: row.summary };
    }
    return { tripup, previous, prompt: fixPrompt(tripup, promptContext(this.db, tripup), previous) };
  }

  private async preview(role: ProviderRole, scope: Scope, prompt: string): Promise<PromptPreview> {
    const choice = await this.options.settings.resolve(role);
    const shape = PROMPT_SHAPES[role];
    if (choice) this.shown.set(`${role}\0${scopeKey(scope)}`, { provider: choice.provider.id, shape });
    return {
      role,
      scope,
      provider: choice?.provider.id ?? null,
      model: choice?.model ?? null,
      local: choice?.local ?? false,
      prompt,
      shape,
      acknowledged: choice ? choice.local || isAcknowledged(this.db, role, scopeKey(scope), choice.provider.id) : false,
    };
  }

  private row(id: number): ProposalRow {
    const row = this.db.prepare(`${PROPOSAL_SELECT} WHERE p.id = ?`).get(id) as unknown as ProposalRow | undefined;
    if (!row) throw new CoreError("not_found", `no fix proposal ${id}`);
    return row;
  }

  private backupsDir() {
    return join(this.options.dataDir, "backups");
  }

  private emitUpdate(id: number) {
    const row = this.row(id);
    this.options.emit({ type: "fix_updated", proposalId: id, tripupKey: row.tripup_key, status: row.status });
  }
}

const now = () => new Date().toISOString();

const asConflict = (error: unknown) => (error instanceof FixRejected ? new CoreError("conflict", error.message) : error);

/**
 * The proposal pinned each target's realpath and bytes at generation: the same files must come out
 * of planning now, with the same content (new files still absent).
 */
function checkAgainstBase(planned: PlannedChange[], base: Record<string, string | null>) {
  for (const change of planned) {
    if (!(change.path in base)) throw new FixRejected(`${change.path}: not the file the fix was generated against (its path resolves elsewhere now); generate it again`);
    if (change.baseHash !== base[change.path]) {
      throw new FixRejected(base[change.path] === null ? `${change.path}: now exists; it was a new file when the fix was generated` : `${change.path}: changed since the fix was generated; generate it again`);
    }
  }
  if (planned.length !== Object.keys(base).length) throw new FixRejected("the proposal's files changed since it was generated; generate it again");
}

function baseHashes(planned: PlannedChange[]): Record<string, string | null> {
  return Object.fromEntries(planned.map((change) => [change.path, change.baseHash]));
}

function diffsOf(planned: PlannedChange[]): FixChangeView[] {
  return planned.map((change) => ({
    path: change.path,
    newFile: change.newFile,
    diff: unifiedDiff(change.path, change.before === null ? null : change.before.toString("utf8"), change.after.toString("utf8")),
  }));
}

function toProposal(row: ProposalRow): FixProposal {
  return {
    id: row.id,
    tripupKey: row.tripup_key,
    detector: row.detector,
    scope: scopeOfRow(row.scope_project_id),
    member: row.member,
    status: row.status,
    error: row.error,
    kind: row.kind,
    summary: row.summary,
    rationale: row.rationale,
    changes: row.diffs ? (JSON.parse(row.diffs) as FixChangeView[]) : [],
    applicable: row.kind !== null && isApplicableKind(row.kind) && row.status !== "failed" && row.status !== "generating",
    provider: row.provider,
    model: row.model,
    escalatedFrom: row.escalated_from,
    rawOutput: row.raw_output,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    appliedAt: row.applied_at,
    revertedAt: row.reverted_at,
  };
}
