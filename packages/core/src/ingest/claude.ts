import { basename, dirname } from "node:path";
import type { UserMessageFilterReason } from "@tripup/contracts";
import { parseShellCommand } from "../shell/parse.ts";
import { lineCount } from "../text.ts";
import {
  EMPTY_OUTPUT,
  MAX_RESULT_TEXT,
  type AdapterEnv,
  type EventDraft,
  type LineAdapter,
  type RecordOutput,
  type ToolResultDraft,
  type TranscriptState,
} from "./adapter.ts";
import { shellEvents } from "./shell-events.ts";
import { classifyUserText, slashCommandSkill, userTypedText } from "./user-text.ts";

/**
 * Claude Code transcripts: `~/.claude/projects/<cwd>/<sessionId>.jsonl` and
 * `<sessionId>/subagents/agent-*.jsonl` (docs/ARCHITECTURE.md, Claude Code).
 */

/** Claude's Read tool reads up to this many lines when no limit is given. */
const READ_DEFAULT_LIMIT = 2000;
const WANTED_TYPES = new Set(["user", "assistant", "system"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

type Json = Record<string, unknown>;

export const claudeAdapter: LineAdapter<TranscriptState> = {
  agent: "claude",
  parserVersion: 3,

  initialState(path) {
    const subagent = basename(dirname(path)) === "subagents";
    const externalId = subagent ? basename(dirname(dirname(path))) : basename(path, ".jsonl");
    return { externalId, role: subagent ? "subagent" : "main", cwd: null, gitRemote: null };
  },

  skip(prefix) {
    const typed = /^\{"type":"([^"]+)"/.exec(prefix);
    if (typed) return !WANTED_TYPES.has(typed[1]!);
    return prefix.includes('"attachment":{');
  },

  parse(record, state, env) {
    const r = record as Json;
    if (!state.cwd && typeof r.cwd === "string") state.cwd = r.cwd;
    const ts = typeof r.timestamp === "string" ? r.timestamp : null;
    if (!ts) return EMPTY_OUTPUT;
    // A forked transcript copies the original's records under new UUIDs; `forkedFrom.messageUuid`
    // names the original, so the copy shares its dedupe key and the original wins.
    const forkedFrom = (r.forkedFrom ?? null) as Json | null;
    const replay = forkedFrom !== null;
    const original = forkedFrom && typeof forkedFrom.messageUuid === "string" ? forkedFrom.messageUuid : null;
    const uuid = original ?? (typeof r.uuid === "string" ? r.uuid : null);
    const message = (r.message ?? {}) as Json;
    switch (r.type) {
      case "assistant":
        return assistant(message, ts, uuid, replay, typeof r.cwd === "string" ? r.cwd : state.cwd, env);
      case "user":
        return user(r, message, ts, uuid, replay, state, env);
      case "system":
        if (r.subtype === "compact_boundary") {
          return { events: [{ kind: "compaction", ts, tool: null, callId: null, dedupeKey: uuid, replay }], results: [] };
        }
        return EMPTY_OUTPUT;
      default:
        return EMPTY_OUTPUT;
    }
  },
};

function assistant(message: Json, ts: string, uuid: string | null, replay: boolean, cwd: string | null, env: AdapterEnv): RecordOutput {
  const events: EventDraft[] = [];
  const content = Array.isArray(message.content) ? (message.content as Json[]) : [];
  for (const block of content) {
    if (block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
    env.rememberTool(block.id, block.name);
    events.push(...toolUse(block.name, block.id, (block.input ?? {}) as Json, ts, cwd, env));
  }
  events.forEach((event, i) => {
    event.dedupeKey = uuid ? `${uuid}:${i}` : null;
    event.replay = replay;
  });
  if (message.stop_reason === "end_turn" && typeof message.id === "string") {
    events.push({ kind: "assistant_end", ts, tool: null, callId: null, dedupeKey: `end:${message.id}`, replay });
  }
  return { events, results: [] };
}

function toolUse(name: string, callId: string, input: Json, ts: string, cwd: string | null, env: AdapterEnv): EventDraft[] {
  const common = { ts, tool: name, callId, dedupeKey: null };
  const str = (value: unknown) => (typeof value === "string" && value.length > 0 ? value : null);
  if (name === "Read") {
    const path = str(input.file_path);
    if (!path) return [];
    const offset = typeof input.offset === "number" && input.offset > 1 ? Math.floor(input.offset) : null;
    const limit = typeof input.limit === "number" && input.limit > 0 ? Math.floor(input.limit) : null;
    const startLine = offset ?? (limit ? 1 : null);
    return [
      {
        kind: "read",
        ...common,
        path: env.realpath(path),
        startLine,
        endLine: startLine === null ? null : startLine + (limit ?? READ_DEFAULT_LIMIT) - 1,
        fromEnd: null,
        whole: startLine === null,
        exact: true,
        rangeShared: false,
        redirected: false,
        via: "Read",
      },
    ];
  }
  if (name === "Grep" || name === "Glob") {
    const path = str(input.path) ?? cwd;
    if (!path) return [];
    return [{ kind: "search", ...common, path: env.realpath(path), pattern: str(input.pattern), via: name }];
  }
  if (name === "Skill") {
    const skill = str(input.skill);
    return skill ? [{ kind: "skill_load", ...common, name: skill, via: "Skill" }] : [];
  }
  if (name === "Bash") {
    const command = str(input.command);
    if (!command) return [];
    return shellEvents(parseShellCommand(command, cwd, env.home), command, cwd, common, env);
  }
  if (EDIT_TOOLS.has(name)) {
    const path = str(input.file_path) ?? str(input.notebook_path);
    return path ? [{ kind: "edit", ...common, path: env.realpath(path), via: name }] : [];
  }
  return [];
}

function user(r: Json, message: Json, ts: string, uuid: string | null, replay: boolean, state: TranscriptState, env: AdapterEnv): RecordOutput {
  const content = message.content;
  const blocks = Array.isArray(content) ? (content as Json[]) : [];
  if (blocks.some((block) => block.type === "tool_result")) return toolResults(r, blocks, ts, uuid, replay, env);

  const raw =
    typeof content === "string" ? content : blocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n");
  const text = userTypedText(raw);
  if (!text.trim()) return EMPTY_OUTPUT;

  const reason = filterReason(r, text, state);
  if (reason === "slash_command") {
    const skill = slashCommandSkill(text);
    const events: EventDraft[] = skill
      ? [{ kind: "skill_load", ts, tool: null, callId: null, name: skill, via: "slash_command", dedupeKey: uuid, replay }]
      : [];
    return { events, results: [], filtered: reason };
  }
  if (reason) return { events: [], results: [], filtered: reason };
  return { events: [{ kind: "user_message", ts, tool: null, callId: null, text, dedupeKey: uuid, replay }], results: [] };
}

function filterReason(r: Json, text: string, state: TranscriptState): UserMessageFilterReason | null {
  if (state.role === "subagent" || r.isSidechain === true) return "subagent_prompt";
  if (r.isMeta === true) return "meta";
  if (r.isCompactSummary === true) return "compaction_summary";
  const contentReason = classifyUserText(text);
  if (contentReason) return contentReason;
  const origin = r.origin as Json | undefined;
  if (r.promptSource === "system" || (origin && origin.kind !== "human")) return "system";
  return null;
}

function toolResults(r: Json, blocks: Json[], ts: string, uuid: string | null, replay: boolean, env: AdapterEnv): RecordOutput {
  const events: EventDraft[] = [];
  const results: ToolResultDraft[] = [];
  const useResult = (r.toolUseResult ?? null) as Json | null;
  const file = useResult && typeof useResult === "object" ? (useResult.file as Json | undefined) : undefined;
  const readMeta =
    file && typeof file.numLines === "number" && typeof file.startLine === "number" && typeof file.totalLines === "number"
      ? { startLine: file.startLine, numLines: file.numLines, totalLines: file.totalLines }
      : null;
  for (const block of blocks) {
    if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
    const callId = block.tool_use_id;
    const tool = env.toolOf(callId);
    const text = resultText(block.content).slice(0, MAX_RESULT_TEXT);
    const isError = block.is_error === true;
    const exitMatch = isError ? /^Exit code (\d+)/.exec(text) : null;
    results.push({
      callId,
      isError,
      text,
      exitCode: exitMatch ? Number(exitMatch[1]) : tool === "Bash" && !isError ? 0 : null,
      readMeta: tool === "Read" || tool === null ? readMeta : null,
      outputLines: outputLines(tool, text, isError, useResult),
    });
    if (isError) {
      events.push({ kind: "tool_error", ts, tool, callId, message: text.slice(0, 500), dedupeKey: `err:${callId}`, replay });
    }
  }
  if (uuid) events.forEach((event, i) => (event.dedupeKey = `${uuid}:${i}`));
  return { events, results };
}

/** Bash: lines of stdout (the result text appends stderr and cwd notices). Read: numbered lines. */
function outputLines(tool: string | null, text: string, isError: boolean, useResult: Json | null): number | null {
  if (tool === "Bash") {
    if (typeof useResult?.stdout === "string") return lineCount(useResult.stdout);
    return isError ? null : lineCount(text);
  }
  if (tool === "Read") {
    const numbered = text.match(/^\s*\d+\t/gm)?.length ?? 0;
    return numbered > 0 ? numbered : null;
  }
  return null;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Json[])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
}
