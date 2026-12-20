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
  const failed = result.isError || (result.exitCode ?? 0) !== 0;
  const base: EventResult = { resultLines: null, evidence: null, resultError: result.isError, exitCode: null, resultExcerpt: failed ? excerptOf(result.text, target.path) : null };
  if (target.kind === "exec") return { ...base, exitCode: result.exitCode };
  if (target.kind !== "read") return base;
  const resultLines = target.rangeShared ? null : (result.readMeta?.numLines ?? result.outputLines);
  const evidence = readEvidence(target, result, resultLines);
  return { ...base, resultLines, evidence, resultExcerpt: evidence === "ok" ? null : excerptOf(result.text, target.path) };
}

const EXCERPT_CHARS = 300;

/** The first evidence line of a result (one naming the event's file first), else its head. */
function excerptOf(text: string, path: string | null): string | null {
  const lines = text.split("\n").filter((candidate) => EVIDENCE_LINE.test(candidate));
  const name = path ? basename(path) : null;
  const line = (name ? lines.find((candidate) => candidate.includes(name)) : undefined) ?? lines[0] ?? text.trim();
  return line ? line.trim().slice(0, EXCERPT_CHARS) : null;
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

/** Result text kept for evidence and excerpts: the head of the output plus every line that is evidence. */
const EVIDENCE_HEAD = 2000;
const EVIDENCE_LINE = /shorter than the provided offset|File does not exist|No such file or directory/;

export function evidenceText(text: string): string {
  if (text.length <= EVIDENCE_HEAD) return text;
  const lines = text
    .slice(EVIDENCE_HEAD)
    .split("\n")
    .filter((line) => EVIDENCE_LINE.test(line))
    .slice(0, 20)
    .map((line) => line.slice(0, 500));
  return [text.slice(0, EVIDENCE_HEAD), ...lines].join("\n");
}

function missingNamed(text: string, name: string): boolean {
  for (const line of text.split("\n")) {
    if (line.includes("No such file or directory") && line.includes(name)) return true;
  }
  return false;
}
