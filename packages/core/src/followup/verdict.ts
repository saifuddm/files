import type { FollowupVerdict } from "@tripup/contracts";

/**
 * Follow-up verdicts (docs/ARCHITECTURE.md, Follow-up): binomial tails against the baseline trip
 * rate. Pure functions; the counts come from follow-up queries.
 */

export const MIN_BASELINE = 10;
export const SIGNIFICANCE = 0.1;
export const MAX_WATCH_SESSIONS = 40;
export const MAX_WATCH_DAYS = 30;

/** P(X ≤ k) for X ~ Binomial(n, p). */
export function binomialCdf(k: number, n: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  // pmf(i + 1) = pmf(i) · (n − i) / (i + 1) · p / (1 − p), in log space to stay finite for large n.
  let logPmf = n * Math.log1p(-p);
  let sum = Math.exp(logPmf);
  const ratio = Math.log(p) - Math.log1p(-p);
  for (let i = 0; i < k; i++) {
    logPmf += Math.log(n - i) - Math.log(i + 1) + ratio;
    sum += Math.exp(logPmf);
  }
  return Math.min(1, sum);
}

/** P(X ≥ k) for X ~ Binomial(n, p). */
export function binomialUpperTail(k: number, n: number, p: number): number {
  return k <= 0 ? 1 : 1 - binomialCdf(k - 1, n, p);
}

export interface VerdictInput {
  baselineEligible: number;
  baselineTripped: number;
  /** Eligible sessions after apply that had the fix, and how many of them tripped. */
  eligible: number;
  tripped: number;
  /** Sessions in scope after apply, and how many of those had the applied content. */
  inScope: number;
  hadFix: number;
  daysSinceApply: number;
}

export interface VerdictResult {
  verdict: FollowupVerdict;
  baselineRate: number | null;
  pFewer: number | null;
  pMore: number | null;
}

export function verdict(input: VerdictInput): VerdictResult {
  if (input.inScope > 0 && input.hadFix === 0) return { verdict: "not_merged", baselineRate: null, pFewer: null, pMore: null };
  if (input.baselineEligible < MIN_BASELINE) return { verdict: "no_baseline", baselineRate: null, pFewer: null, pMore: null };
  const p0 = input.baselineTripped / input.baselineEligible;
  const pFewer = binomialCdf(input.tripped, input.eligible, p0);
  const pMore = binomialUpperTail(input.tripped, input.eligible, p0 / 2);
  let result: FollowupVerdict;
  if (input.eligible > 0 && pFewer < SIGNIFICANCE) result = "working";
  else if (pMore < SIGNIFICANCE) result = "failing";
  else if (input.eligible >= MAX_WATCH_SESSIONS || input.daysSinceApply >= MAX_WATCH_DAYS) result = "inconclusive";
  else result = "watching";
  return { verdict: result, baselineRate: p0, pFewer, pMore };
}
