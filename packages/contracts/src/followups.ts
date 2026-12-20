import { z } from "zod";
import { DetectorName } from "./findings.ts";
import { FixKind } from "./fixes.ts";
import { Scope } from "./scopes.ts";
import { Agent } from "./sources.ts";

// Verdict rules are in docs/ARCHITECTURE.md (Follow-up).

export const FollowupVerdict = z.enum([
  /** Fewer than 10 eligible baseline sessions: counts only. */
  "no_baseline",
  /** Sessions ran in scope after apply, but none had the applied hash: commit and merge it. */
  "not_merged",
  "watching",
  "working",
  "failing",
  /** Still watching after 40 eligible sessions or 30 days. */
  "inconclusive",
]);
export type FollowupVerdict = z.infer<typeof FollowupVerdict>;

export const FollowupCounts = z.object({
  baselineEligible: z.number().int(),
  baselineTripped: z.number().int(),
  eligible: z.number().int(),
  tripped: z.number().int(),
  /** Sessions in scope after apply (idle 30 minutes), with or without the fix. */
  inScope: z.number().int(),
});
export type FollowupCounts = z.infer<typeof FollowupCounts>;

export const FollowupSession = z.object({
  sessionId: z.number().int(),
  agent: Agent,
  startedAt: z.string(),
  phase: z.enum(["baseline", "after"]),
  tripped: z.boolean(),
});
export type FollowupSession = z.infer<typeof FollowupSession>;

export const Followup = z.object({
  proposalId: z.number().int(),
  tripupKey: z.string(),
  detector: DetectorName,
  scope: Scope,
  title: z.string(),
  kind: FixKind,
  appliedAt: z.string(),
  revertedAt: z.string().nullable(),
  /** null for repeated_correction, which reports a recurrence count only. */
  verdict: FollowupVerdict.nullable(),
  counts: FollowupCounts,
  /** Baseline trip rate p0 = tripped / eligible; null without a baseline. */
  baselineRate: z.number().nullable(),
  /** P(X ≤ k | Binomial(n, p0)) and P(X ≥ k | Binomial(n, p0 / 2)). */
  pFewer: z.number().nullable(),
  pMore: z.number().nullable(),
  /** repeated_correction: sessions after apply with a correction in the same cluster. */
  recurrences: z.number().int().nullable(),
  /** When failing: the next rung of the ladder to generate, pre-filled with "the previous fix did not work". */
  nextRung: FixKind.nullable(),
});
export type Followup = z.infer<typeof Followup>;

export const FollowupDetail = Followup.extend({
  /** Before/after squares, oldest first. */
  sessions: z.array(FollowupSession),
});
export type FollowupDetail = z.infer<typeof FollowupDetail>;
