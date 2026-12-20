import type { FollowupVerdict } from "@tripup/contracts";

/**
 * Follow-up verdicts (docs/ARCHITECTURE.md, Follow-up): binomial tails against the baseline trip
 * rate. Pure functions; the counts come from follow-up queries.
 */

export const MIN_BASELINE = 10;
export const SIGNIFICANCE = 0.1;
export const MAX_WATCH_SESSIONS = 40;
export const MAX_WATCH_DAYS = 30;
/**
 * Tails are sums of floating-point terms: one that equals the significance level exactly (2/10
 * baseline, 1 of 1 after: P = 0.1) may come out a hair below it. Below means below by more than this.
 */
const EPSILON = 1e-9;

/** log P(X = i) for X ~ Binomial(n, p), 0 < p < 1. */
function logPmf(i: number, n: number, p: number): number {
  return logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log1p(-p);
}

function logChoose(n: number, k: number): number {
  let sum = 0;
  for (let j = 1; j <= k; j++) sum += Math.log(n - k + j) - Math.log(j);
  return sum;
}

/** P(X ≤ k) for X ~ Binomial(n, p), summed term by term. */
export function binomialCdf(k: number, n: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  let sum = 0;
  for (let i = 0; i <= k; i++) sum += Math.exp(logPmf(i, n, p));
  return Math.min(1, sum);
}

/** P(X ≥ k) for X ~ Binomial(n, p), summed directly over the upper tail (not 1 − CDF, which loses precision). */
export function binomialUpperTail(k: number, n: number, p: number): number {
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  let sum = 0;
  for (let i = k; i <= n; i++) sum += Math.exp(logPmf(i, n, p));
  return Math.min(1, sum);
}

const significant = (p: number) => p < SIGNIFICANCE - EPSILON;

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
  if (input.eligible > 0 && significant(pFewer)) result = "working";
  else if (significant(pMore)) result = "failing";
  else if (input.eligible >= MAX_WATCH_SESSIONS || input.daysSinceApply >= MAX_WATCH_DAYS) result = "inconclusive";
  else result = "watching";
  return { verdict: result, baselineRate: p0, pFewer, pMore };
}
