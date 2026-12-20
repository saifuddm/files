import { z } from "zod";

// Fix generation and apply are built in phase 2; the provider output schema is fixed by docs/ARCHITECTURE.md.

export const FixKind = z.enum([
  "doc_edit",
  "skill_edit",
  "skill_description",
  "remove_reference",
  "hook",
  "lint_rule",
]);
export type FixKind = z.infer<typeof FixKind>;

/** Kinds v1 can apply; hook and lint_rule are shown as text only. */
export const APPLICABLE_FIX_KINDS: readonly FixKind[] = [
  "doc_edit",
  "skill_edit",
  "skill_description",
  "remove_reference",
];

export const FixEdit = z.object({ oldText: z.string().min(1), newText: z.string() });

export const FixChange = z.union([
  z.object({ path: z.string(), edits: z.array(FixEdit).min(1) }),
  z.object({ path: z.string(), newContent: z.string() }),
]);
export type FixChange = z.infer<typeof FixChange>;

export const FixProposalOutput = z.object({
  kind: FixKind,
  summary: z.string(),
  rationale: z.string(),
  changes: z.array(FixChange).min(1),
});
export type FixProposalOutput = z.infer<typeof FixProposalOutput>;

export const FixStatus = z.enum(["generating", "ready", "failed", "applied", "reverted"]);
export type FixStatus = z.infer<typeof FixStatus>;
