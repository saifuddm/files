/**
 * Unified diffs for showing fix proposals. Line-based LCS with 3 lines of context; documents are
 * small (the catalog stores no content over 1 MB), and very large inputs fall back to one hunk.
 */

const CONTEXT = 3;
const MAX_CELLS = 16_000_000;

type Op = { type: " " | "-" | "+"; line: string };

export function unifiedDiff(path: string, before: string | null, after: string): string {
  const a = before === null ? [] : splitLines(before);
  const b = splitLines(after);
  const ops = a.length * b.length > MAX_CELLS ? [...a.map((line): Op => ({ type: "-", line })), ...b.map((line): Op => ({ type: "+", line }))] : lcsOps(a, b);
  const header = [`--- ${before === null ? "/dev/null" : `a${path}`}`, `+++ b${path}`];
  return [...header, ...hunks(ops)].join("\n") + "\n";
}

function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

function lcsOps(a: string[], b: string[]): Op[] {
  // Trim the common prefix and suffix first: most edits touch a few lines.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i]![j] = midA[i] === midB[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const ops: Op[] = a.slice(0, start).map((line) => ({ type: " ", line }));
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && midA[i] === midB[j]) {
      ops.push({ type: " ", line: midA[i]! });
      i++;
      j++;
    } else if (i < n && (j === m || table[i + 1]![j]! >= table[i]![j + 1]!)) {
      // Deletions before insertions, as diff(1) prints them.
      ops.push({ type: "-", line: midA[i]! });
      i++;
    } else {
      ops.push({ type: "+", line: midB[j]! });
      j++;
    }
  }
  for (const line of a.slice(endA)) ops.push({ type: " ", line });
  return ops;
}

function hunks(ops: Op[]): string[] {
  const out: string[] = [];
  let index = 0;
  let lineA = 1;
  let lineB = 1;
  while (index < ops.length) {
    // Find the next change.
    let change = index;
    while (change < ops.length && ops[change]!.type === " ") change++;
    if (change === ops.length) break;
    const start = Math.max(index, change - CONTEXT);
    for (let k = index; k < start; k++) {
      lineA++;
      lineB++;
    }
    // Extend while changes are within 2 × CONTEXT of each other.
    let end = change;
    let lastChange = change;
    while (end < ops.length) {
      if (ops[end]!.type !== " ") lastChange = end;
      else if (end - lastChange > CONTEXT * 2) break;
      end++;
    }
    end = Math.min(ops.length, lastChange + CONTEXT + 1);
    const body = ops.slice(start, end);
    const countA = body.filter((op) => op.type !== "+").length;
    const countB = body.filter((op) => op.type !== "-").length;
    out.push(`@@ -${countA === 0 ? lineA - 1 : lineA},${countA} +${countB === 0 ? lineB - 1 : lineB},${countB} @@`);
    for (const op of body) out.push(`${op.type}${op.line}`);
    lineA += countA;
    lineB += countB;
    index = end;
  }
  return out;
}
