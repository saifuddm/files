import { describe, expect, it } from "vitest";
import { binomialCdf, binomialUpperTail, verdict, type VerdictInput } from "../src/followup/verdict.ts";

/** Independent reference: the binomial sum with exact BigInt combinations, for rational p = num/den. */
function exactCdf(k: number, n: number, num: number, den: number): number {
  let sum = 0;
  let choose = 1n;
  for (let i = 0; i <= Math.min(k, n); i++) {
    if (i > 0) choose = (choose * BigInt(n - i + 1)) / BigInt(i);
    const numerator = choose * BigInt(num) ** BigInt(i) * BigInt(den - num) ** BigInt(n - i);
    sum += Number(numerator) / Number(BigInt(den) ** BigInt(n));
  }
  return sum;
}

describe("binomial tails", () => {
  it("match a direct sum", () => {
    for (const [k, n, num, den] of [
      [0, 10, 1, 2],
      [3, 10, 3, 10],
      [1, 20, 1, 4],
      [7, 25, 2, 5],
      [12, 40, 1, 5],
      [39, 40, 1, 2],
    ] as const) {
      expect(binomialCdf(k, n, num / den)).toBeCloseTo(exactCdf(k, n, num, den), 12);
      expect(binomialUpperTail(k, n, num / den)).toBeCloseTo(1 - exactCdf(k - 1, n, num, den), 12);
    }
  });

  it("handle the edges", () => {
    expect(binomialCdf(-1, 5, 0.3)).toBe(0);
    expect(binomialCdf(5, 5, 0.3)).toBe(1);
    expect(binomialCdf(0, 5, 0)).toBe(1);
    expect(binomialCdf(2, 5, 1)).toBe(0);
    expect(binomialUpperTail(0, 5, 0.3)).toBe(1);
    // Large n stays finite (log-space pmf).
    expect(binomialCdf(500, 1000, 0.5)).toBeCloseTo(0.5126125, 6);
  });
});

describe("verdict", () => {
  const base: VerdictInput = { baselineEligible: 20, baselineTripped: 10, eligible: 0, tripped: 0, inScope: 0, hadFix: 0, daysSinceApply: 1 };
  const at = (fields: Partial<VerdictInput>) => verdict({ ...base, ...fields });

  it("does not call a tail exactly at the significance level significant (2/10 baseline, 1 of 1 after: P = 0.1)", () => {
    const result = at({ baselineEligible: 10, baselineTripped: 2, eligible: 1, tripped: 1, inScope: 1, hadFix: 1 });
    expect(result.pMore).toBeCloseTo(0.1, 12);
    expect(result.verdict).toBe("watching");
  });

  it("says not_merged when sessions ran in scope but none had the fix, before any baseline check", () => {
    expect(at({ inScope: 5, hadFix: 0, baselineEligible: 3 }).verdict).toBe("not_merged");
  });

  it("needs a baseline of 10 eligible sessions", () => {
    expect(at({ baselineEligible: 9, baselineTripped: 9, eligible: 10, tripped: 0, inScope: 10, hadFix: 10 }).verdict).toBe("no_baseline");
    expect(at({ baselineEligible: 10, baselineTripped: 5, eligible: 10, tripped: 0, inScope: 10, hadFix: 10 }).verdict).toBe("working");
  });

  it("is working when so few tripped that P(X ≤ k | p0) < 0.10", () => {
    // p0 = 0.5, n = 6, k = 0: 1/64 ≈ 0.016 → working. n = 3, k = 0: 1/8 = 0.125 → not yet.
    expect(at({ eligible: 6, tripped: 0, inScope: 6, hadFix: 6 })).toMatchObject({ verdict: "working", baselineRate: 0.5, pFewer: expect.closeTo(1 / 64, 12) });
    expect(at({ eligible: 3, tripped: 0, inScope: 3, hadFix: 3 }).verdict).toBe("watching");
  });

  it("is failing when so many tripped that P(X ≥ k | p0/2) < 0.10", () => {
    // p0/2 = 0.25, n = 4, k = 3: P(X ≥ 3) = (4·0.25³·0.75 + 0.25⁴) = 13/256 ≈ 0.051 → failing.
    const result = at({ eligible: 4, tripped: 3, inScope: 4, hadFix: 4 });
    expect(result.verdict).toBe("failing");
    expect(result.pMore).toBeCloseTo(13 / 256, 12);
    // k = 2: P(X ≥ 2) = 1 − 0.75⁴ − 4·0.25·0.75³ = 67/256 ≈ 0.26 → watching.
    expect(at({ eligible: 4, tripped: 2, inScope: 4, hadFix: 4 }).verdict).toBe("watching");
  });

  it("ends inconclusive after 40 eligible sessions or 30 days, and not before", () => {
    // p0 = 0.5, n = 5, k = 2: P(X ≤ 2 | 0.5) = 0.5 and P(X ≥ 2 | 0.25) ≈ 0.37, so neither test decides.
    expect(at({ eligible: 5, tripped: 2, inScope: 5, hadFix: 5, daysSinceApply: 29 }).verdict).toBe("watching");
    expect(at({ eligible: 5, tripped: 2, inScope: 5, hadFix: 5, daysSinceApply: 30 }).verdict).toBe("inconclusive");
    // p0 = 0.2: n = 39, k = 5 gives P(X ≤ 5 | 0.2) ≈ 0.18 and P(X ≥ 5 | 0.1) ≈ 0.35; n = 40, k = 5: 0.16 and 0.37.
    const low = { baselineTripped: 4 };
    expect(at({ ...low, eligible: 39, tripped: 5, inScope: 39, hadFix: 39 }).verdict).toBe("watching");
    expect(at({ ...low, eligible: 40, tripped: 5, inScope: 40, hadFix: 40 }).verdict).toBe("inconclusive");
  });
});
