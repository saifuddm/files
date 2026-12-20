import { join } from "node:path";
import {
  FixProposalOutput,
  FixProviderOutput,
  parseScopeKey,
  scopeKey,
  type Ack,
  type CoreEvent,
  type FixChangeView,
  type FixKind,
  type FixProposal,
  type FixStatus,
  type PromptPreview,
  type ProviderRole,
  type Scope,
} from "@tripup/contracts";
import { acknowledge, isAcknowledged } from "../acks.ts";
import { transaction, type Db } from "../db/open.ts";
import { detectPromptSample } from "../detect/run.ts";
import { CoreError } from "../errors.ts";
import { generateJson, ProviderError } from "../providers/index.ts";
import type { SettingsStore } from "../settings.ts";
import { getTripup } from "../tripups/query.ts";
import { applyChanges, checkBase, revertChanges, type AppliedFile, type WriteFile } from "./apply.ts";
import { unifiedDiff } from "./diff.ts";
import { fixPrompt, promptDocuments } from "./prompt.ts";
import { describeTextOnly, FixRejected, isApplicableKind, normalizeProviderOutput, planChanges, type PlannedChange } from "./targets.ts";

/**
 * Fix proposals (docs/ARCHITECTURE.md, Fixes): generation with the `fix` provider, validation,
 * apply, and revert. Generation state lives on the proposal row (generating, ready, failed + error);
 * apply and revert are recorded in `applies`.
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
  created_at: string;
  updated_at: string;
  applied_at: string | null;
  reverted_at: string | null;
}

const PROPOSAL_SELECT = `SELECT p.*,
  (SELECT a.applied_at FROM applies a WHERE a.proposal_id = p.id ORDER BY a.id DESC LIMIT 1) AS applied_at,
  (SELECT a.reverted_at FROM applies a WHERE a.proposal_id = p.id ORDER BY a.id DESC LIMIT 1) AS reverted_at
  FROM fix_proposals p`;

const scopeOfRow = (projectId: number | null): Scope => (projectId === null ? { kind: "global" } : { kind: "project", projectId });

export class FixService {
  private readonly options: FixServiceOptions;
  private readonly db: Db;

  constructor(options: FixServiceOptions) {
    this.options = options;
    this.db = options.db;
  }

  /** Proposals left `generating` by a core that stopped are failed, so they can be generated again. */
  failInterrupted() {
    this.db.prepare("UPDATE fix_proposals SET status = 'failed', error = 'interrupted: the core stopped while generating', updated_at = ? WHERE status = 'generating'").run(now());
  }

  list(tripupKey: string | null): FixProposal[] {
    const rows = this.db.prepare(`${PROPOSAL_SELECT} ${tripupKey ? "WHERE p.tripup_key = ?" : ""} ORDER BY p.id DESC`).all(...(tripupKey ? [tripupKey] : [])) as unknown as ProposalRow[];
    return rows.map(toProposal);
  }

  get(id: number): FixProposal {
    const row = this.db.prepare(`${PROPOSAL_SELECT} WHERE p.id = ?`).get(id) as unknown as ProposalRow | undefined;
    if (!row) throw new CoreError("not_found", `no fix proposal ${id}`);
    return toProposal(row);
  }

  async fixPromptPreview(key: string, escalateFrom: number | null): Promise<PromptPreview> {
    const { tripup, prompt } = this.buildPrompt(key, escalateFrom);
    return this.preview("fix", tripup.scope, prompt);
  }

  async detectPromptPreview(scopeText: string): Promise<PromptPreview> {
    const scope = parseScopeKey(scopeText);
    if (!scope || scope.kind !== "project") throw new CoreError("bad_request", "repeated_correction runs per project: pass scope=project:<id>");
    const prompt = detectPromptSample(this.db, scope.projectId) ?? "(No session in this project has a message that looks like a correction yet, so there is nothing to send.)";
    return this.preview("detect", scope, prompt);
  }

  async acknowledge(role: ProviderRole, scopeText: string): Promise<Ack> {
    const scope = parseScopeKey(scopeText);
    if (!scope) throw new CoreError("bad_request", `bad scope ${JSON.stringify(scopeText)}: use global or project:<id>`);
    const choice = await this.options.settings.resolve(role);
    if (!choice) throw new CoreError("bad_request", `no ${role} provider is set`);
    const at = now();
    acknowledge(this.db, role, scopeKey(scope), choice.provider.id, at);
    return { role, scope: scopeKey(scope), provider: choice.provider.id, acknowledgedAt: at };
  }

  /** Starts generating a fix; resolves with the `generating` proposal. Progress arrives as `fix_updated` events. */
  async generate(key: string, escalateFrom: number | null): Promise<FixProposal> {
    const { tripup, prompt, previous } = this.buildPrompt(key, escalateFrom);
    if (!tripup.applicable) throw new CoreError("conflict", "this trip-up is about read-only documents or a plugin roll-up; it has no fix to apply");
    const choice = await this.options.settings.resolve("fix");
    if (!choice) throw new CoreError("bad_request", "no fix provider is set and none is signed in (claude or codex)");
    if (!choice.provider.local && !isAcknowledged(this.db, "fix", scopeKey(tripup.scope), choice.provider.id)) {
      throw new CoreError("ack_required", `show the prompt (GET fix-prompt) and acknowledge sending it to ${choice.provider.id} for ${scopeKey(tripup.scope)} first`);
    }
    if (this.db.prepare("SELECT 1 FROM fix_proposals WHERE tripup_key = ? AND status = 'generating'").get(key)) {
      throw new CoreError("conflict", "a fix for this trip-up is already being generated");
    }
    const at = now();
    const { id } = this.db
      .prepare(
        `INSERT INTO fix_proposals (tripup_key, detector, scope_project_id, subject, status, provider, model, prompt, escalated_from, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'generating', ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(key, tripup.detector, tripup.scope.kind === "global" ? null : tripup.scope.projectId, tripup.subject, choice.provider.id, choice.model, prompt, previous?.id ?? null, at, at) as { id: number };
    this.emitUpdate(id);
    void this.runGeneration(id, tripup.scope, prompt, choice);
    return this.get(id);
  }

  private async runGeneration(id: number, scope: Scope, prompt: string, choice: NonNullable<Awaited<ReturnType<SettingsStore["resolve"]>>>) {
    let raw: string | null = null;
    try {
      const effort = (await this.options.settings.get()).effort;
      const reply = await generateJson(choice.provider, { prompt, schema: FixProviderOutput, model: choice.model, effort, role: "fix" });
      raw = reply.raw;
      const output = FixProposalOutput.parse(normalizeProviderOutput(reply.value));
      const planned = isApplicableKind(output.kind) ? planChanges(this.db, scope, output) : describeTextOnly(output);
      this.db
        .prepare(
          `UPDATE fix_proposals SET status = 'ready', error = NULL, kind = ?, summary = ?, rationale = ?, changes = ?, base_hashes = ?, diffs = ?, raw_output = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(output.kind, output.summary, output.rationale, JSON.stringify(output), JSON.stringify(baseHashes(planned)), JSON.stringify(diffsOf(planned)), now(), id);
    } catch (error) {
      if (error instanceof ProviderError) raw = error.raw;
      this.db
        .prepare("UPDATE fix_proposals SET status = 'failed', error = ?, raw_output = ?, updated_at = ? WHERE id = ?")
        .run((error as Error).message.slice(0, 2000), raw?.slice(0, 100_000) ?? null, now(), id);
    }
    this.emitUpdate(id);
  }

  apply(id: number): FixProposal {
    const row = this.row(id);
    if (row.status !== "ready" && row.status !== "reverted") throw new CoreError("conflict", `proposal ${id} is ${row.status}; only a ready or reverted proposal can be applied`);
    if (!row.kind || !isApplicableKind(row.kind)) throw new CoreError("conflict", `${row.kind ?? "this"} fixes are shown as text only; install them by hand`);
    const output = FixProposalOutput.parse(JSON.parse(row.changes!));
    let applied: AppliedFile[];
    try {
      const base = JSON.parse(row.base_hashes!) as Record<string, string | null>;
      checkBase(base);
      const planned = planChanges(this.db, scopeOfRow(row.scope_project_id), output);
      applied = applyChanges(planned, base, this.backupsDir(), this.options.write);
    } catch (error) {
      if (error instanceof FixRejected) throw new CoreError("conflict", error.message);
      throw error;
    }
    const at = now();
    transaction(this.db, () => {
      this.db.prepare("INSERT INTO applies (proposal_id, applied_at, files) VALUES (?, ?, ?)").run(id, at, JSON.stringify(applied));
      this.db.prepare("UPDATE fix_proposals SET status = 'applied', error = NULL, updated_at = ? WHERE id = ?").run(at, id);
    });
    this.options.filesChanged();
    this.emitUpdate(id);
    return this.get(id);
  }

  revert(id: number): FixProposal {
    const row = this.row(id);
    const apply = this.db.prepare("SELECT id, files FROM applies WHERE proposal_id = ? AND reverted_at IS NULL ORDER BY id DESC LIMIT 1").get(id) as
      | { id: number; files: string }
      | undefined;
    if (row.status !== "applied" || !apply) throw new CoreError("conflict", `proposal ${id} is ${row.status}; only an applied proposal can be reverted`);
    try {
      revertChanges(JSON.parse(apply.files) as AppliedFile[], this.backupsDir(), this.options.write);
    } catch (error) {
      if (error instanceof FixRejected) throw new CoreError("conflict", error.message);
      throw error;
    }
    const at = now();
    transaction(this.db, () => {
      this.db.prepare("UPDATE applies SET reverted_at = ? WHERE id = ?").run(at, apply.id);
      this.db.prepare("UPDATE fix_proposals SET status = 'reverted', updated_at = ? WHERE id = ?").run(at, id);
    });
    this.options.filesChanged();
    this.emitUpdate(id);
    return this.get(id);
  }

  private buildPrompt(key: string, escalateFrom: number | null) {
    const tripup = getTripup(this.db, key);
    if (!tripup) throw new CoreError("not_found", `no trip-up ${key}`);
    let previous: { id: number; kind: FixKind; summary: string | null } | null = null;
    if (escalateFrom !== null) {
      const row = this.row(escalateFrom);
      if (row.tripup_key !== key || !row.kind) throw new CoreError("bad_request", `proposal ${escalateFrom} is not a generated fix for this trip-up`);
      previous = { id: row.id, kind: row.kind, summary: row.summary };
    }
    return { tripup, previous, prompt: fixPrompt(tripup, promptDocuments(this.db, tripup), previous) };
  }

  private async preview(role: ProviderRole, scope: Scope, prompt: string): Promise<PromptPreview> {
    const choice = await this.options.settings.resolve(role);
    return {
      role,
      scope,
      provider: choice?.provider.id ?? null,
      model: choice?.model ?? null,
      local: choice?.provider.local ?? false,
      prompt,
      acknowledged: choice ? choice.provider.local || isAcknowledged(this.db, role, scopeKey(scope), choice.provider.id) : false,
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

function baseHashes(planned: PlannedChange[]): Record<string, string | null> {
  return Object.fromEntries(planned.map((change) => [change.path, change.baseHash]));
}

function diffsOf(planned: PlannedChange[]): FixChangeView[] {
  return planned.map((change) => ({ path: change.path, newFile: change.newFile, diff: unifiedDiff(change.path, change.before, change.after) }));
}

function toProposal(row: ProposalRow): FixProposal {
  return {
    id: row.id,
    tripupKey: row.tripup_key,
    detector: row.detector,
    scope: scopeOfRow(row.scope_project_id),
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
