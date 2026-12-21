import { z } from "zod";
import { DetectorName } from "./findings.ts";
import { Scope } from "./scopes.ts";
import { ProviderId, ProviderRole } from "./providers.ts";

/** The fix ladder, weakest first (docs/ARCHITECTURE.md, Fixes). `architecture` is advice only. */
export const FixKind = z.enum([
  "file_edit",
  "doc_edit",
  "skill_edit",
  "skill_description",
  "remove_reference",
  "hook",
  "lint_rule",
]);
export type FixKind = z.infer<typeof FixKind>;

export const FIX_LADDER: readonly FixKind[] = FixKind.options;

/** Kinds v1 can apply; hook and lint_rule are shown as text only. */
export const APPLICABLE_FIX_KINDS: readonly FixKind[] = [
  "file_edit",
  "doc_edit",
  "skill_edit",
  "skill_description",
  "remove_reference",
];

export const FixEdit = z.object({ oldText: z.string().min(1), newText: z.string() });
export type FixEdit = z.infer<typeof FixEdit>;

export const FixChange = z.union([
  z.object({ path: z.string(), edits: z.array(FixEdit).min(1) }),
  z.object({ path: z.string(), newContent: z.string() }),
]);
export type FixChange = z.infer<typeof FixChange>;

/** A validated proposal: edits to existing files, or whole content for new files. */
export const FixProposalOutput = z.object({
  kind: FixKind,
  summary: z.string(),
  rationale: z.string(),
  changes: z.array(FixChange).min(1),
});
export type FixProposalOutput = z.infer<typeof FixProposalOutput>;

/**
 * What the `fix` provider is asked to return. Structured-output modes (Codex, Ollama) need every
 * property required and no unions of objects, so a change carries both fields: `edits` for an
 * existing file, `newContent` (non-null, with no edits) for a new file. Normalized to FixProposalOutput.
 */
export const FixProviderOutput = z.strictObject({
  kind: FixKind,
  summary: z.string(),
  rationale: z.string(),
  changes: z.array(
    z.strictObject({
      path: z.string(),
      edits: z.array(z.strictObject({ oldText: z.string(), newText: z.string() })),
      newContent: z.string().nullable(),
    }),
  ),
});
export type FixProviderOutput = z.infer<typeof FixProviderOutput>;

export const FixStatus = z.enum(["generating", "ready", "failed", "applied", "reverted"]);
export type FixStatus = z.infer<typeof FixStatus>;

export const FixChangeView = z.object({
  path: z.string(),
  newFile: z.boolean(),
  /** Unified diff against the content at generation time. */
  diff: z.string(),
});
export type FixChangeView = z.infer<typeof FixChangeView>;

export const FixProposal = z.object({
  id: z.number().int(),
  tripupKey: z.string(),
  detector: DetectorName,
  scope: Scope,
  /** The member of a `fixPerMember` trip-up this fix is for (an unused skill); null otherwise. */
  member: z.string().nullable(),
  status: FixStatus,
  /** Why generation, validation, apply, or revert failed. */
  error: z.string().nullable(),
  kind: FixKind.nullable(),
  summary: z.string().nullable(),
  rationale: z.string().nullable(),
  changes: z.array(FixChangeView),
  /** The kind can be applied and every target is writable. */
  applicable: z.boolean(),
  provider: ProviderId,
  model: z.string().nullable(),
  /** The failed fix this one escalates from (the next rung of the ladder). */
  escalatedFrom: z.number().int().nullable(),
  /** The provider's raw reply, kept when generation or validation failed. */
  rawOutput: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  appliedAt: z.string().nullable(),
  revertedAt: z.string().nullable(),
});
export type FixProposal = z.infer<typeof FixProposal>;

/** The exact text a provider will receive, shown before the first send per scope. */
export const PromptPreview = z.object({
  role: ProviderRole,
  scope: Scope,
  provider: ProviderId.nullable(),
  model: z.string().nullable(),
  /** The model is verified to run on this Mac (a local Ollama model); the CLIs and Ollama cloud models send the prompt off it. */
  local: z.boolean(),
  prompt: z.string(),
  /** The prompt's shape (template version); pass it with `provider` when acknowledging. */
  shape: z.string(),
  /** The user acknowledged sending prompts for this role and scope to this provider. */
  acknowledged: z.boolean(),
});
export type PromptPreview = z.infer<typeof PromptPreview>;
