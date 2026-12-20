import { basename } from "node:path";
import type { EventKind, EventResult, ReadEvidence } from "@tripup/contracts";
import type { ToolResultDraft } from "./adapter.ts";

/** The stored columns of an event that a tool result is judged against. */
export interface ResultTarget {
  kind: EventKind;
  path: string | null;
  exact: boolean;
  rangeShared: boolean;
}

/**
 * Turns a tool result into the result columns of one event with the same call ID
 * (docs/ARCHITECTURE.md, Read evidence).
 */
export function resultFor(target: ResultTarget, result: ToolResultDraft): EventResult {
  const base: EventResult = { resultLines: null, evidence: null, resultError: result.isError, exitCode: null };
  if (target.kind === "exec") return { ...base, exitCode: result.exitCode };
  if (target.kind !== "read") return base;
  const resultLines = target.rangeShared ? null : (result.readMeta?.numLines ?? result.outputLines);
  return { ...base, resultLines, evidence: readEvidence(target, result, resultLines) };
}

function readEvidence(target: ResultTarget, result: ToolResultDraft, resultLines: number | null): ReadEvidence {
  const meta = result.readMeta;
  if (/shorter than the provided offset/.test(result.text) || (meta && meta.numLines === 0 && meta.startLine > meta.totalLines)) {
    return "past_end";
  }
  if (/File does not exist/.test(result.text) || (target.path && missingNamed(result.text, basename(target.path)))) return "missing";
  if (result.isError) return "error";
  if (target.exact && !target.rangeShared && (result.exitCode ?? 0) === 0 && resultLines === 0) return "empty";
  return "ok";
}

function missingNamed(text: string, name: string): boolean {
  for (const line of text.split("\n")) {
    if (line.includes("No such file or directory") && line.includes(name)) return true;
  }
  return false;
}
