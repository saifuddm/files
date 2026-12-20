import { z } from "zod";

// Follow-up is built in phase 2; verdict rules are in docs/ARCHITECTURE.md (Follow-up).

export const FollowupVerdict = z.enum([
  /** Fewer than 10 eligible baseline sessions: counts only. */
  "no_baseline",
  /** Sessions ran in scope, but none had the applied hash. */
  "not_merged",
  "watching",
  "working",
  "failing",
  "inconclusive",
]);
export type FollowupVerdict = z.infer<typeof FollowupVerdict>;

export const FollowupCounts = z.object({
  baselineEligible: z.number().int(),
  baselineTripped: z.number().int(),
  eligible: z.number().int(),
  tripped: z.number().int(),
});
export type FollowupCounts = z.infer<typeof FollowupCounts>;
