import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseShellCommand } from "../shell/parse.ts";
import { lineCount } from "../text.ts";
import {
  EMPTY_OUTPUT,
  MAX_RESULT_TEXT,
  type AdapterEnv,
  type EventDraft,
  type LineAdapter,
  type RecordOutput,
  type TranscriptState,
} from "./adapter.ts";
import { shellEvents } from "./shell-events.ts";
import { classifyUserText, userTypedText } from "./user-text.ts";

/**
 * Codex rollouts: `~/.codex/sessions/**` and `~/.codex/archived_sessions/*`, `.jsonl` or `.jsonl.zst`
 * (docs/ARCHITECTURE.md, Codex).
 */

export interface CodexState extends TranscriptState {
  metaSeen: boolean;
  /** This transcript's own thread id. */
  threadId: string | null;
  /** Subagent transcripts replay the parent's history up to this ordinal. */
  historyStart: number | null;
  /** The file logs `CommandExecution` items, so `exec` JavaScript and `apply_patch` calls are not parsed. */
  commandItems: boolean;
  /** Events came from the JavaScript fallback; switching to command items needs a re-read. */
  fallbackEmitted: boolean;
}

const UUID_IN_NAME = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(\.zst)?$/;
const KEPT_RESPONSE_ITEMS = new Set(["custom_tool_call", "custom_tool_call_output", "function_call", "function_call_output", "message"]);
const KEPT_EVENTS = new Set(["item_completed", "task_complete"]);
const KEPT_ITEMS = new Set(["CommandExecution", "FileChange", "UserMessage"]);
const SHELL_FUNCTIONS = new Set(["exec_command", "shell", "shell_command"]);

type Json = Record<string, unknown>;

export const codexAdapter: LineAdapter<CodexState> = {
  agent: "codex",
  parserVersion: 5,

  initialState(path) {
    return {
      externalId: UUID_IN_NAME.exec(basename(path))?.[1] ?? basename(path),
      role: "main",
      cwd: null,
      gitRemote: null,
      metaSeen: false,
      threadId: null,
      historyStart: null,
      commandItems: false,
      fallbackEmitted: false,
    };
  },

  skip(prefix) {
    const match = /"type":"([a-z_]+)","payload":\{"type":"([A-Za-z_]+)"/.exec(prefix);
    if (!match) return !/"type":"(session_meta|compacted)"/.test(prefix) && prefix.includes('"payload":');
    const [, type, payloadType] = match;
    if (type === "response_item") {
      if (payloadType === "message") return !prefix.includes('"role":"user"');
      return !KEPT_RESPONSE_ITEMS.has(payloadType!);
    }
    if (type === "event_msg") {
      if (!KEPT_EVENTS.has(payloadType!)) return true;
      const item = /"item":\{"type":"([A-Za-z]+)"/.exec(prefix);
      return payloadType === "item_completed" && item !== null && !KEPT_ITEMS.has(item[1]!);
    }
    return type !== "session_meta" && type !== "compacted";
  },

  parse(record, state, env) {
    const r = record as Json;
    const ts = typeof r.timestamp === "string" ? r.timestamp : null;
    const payload = (r.payload ?? {}) as Json;
    if (!ts) return EMPTY_OUTPUT;
    if (r.type === "session_meta") {
      sessionMeta(payload, state);
      return EMPTY_OUTPUT;
    }
    const replay = typeof r.ordinal === "number" && state.historyStart !== null && r.ordinal < state.historyStart;
    const out = parsePayload(r, payload, ts, replay, state, env);
    if (replay) for (const event of out.events) event.replay = true;
    return out;
  },
};

function sessionMeta(payload: Json, state: CodexState) {
  if (state.metaSeen) return;
  state.metaSeen = true;
  const id = typeof payload.id === "string" ? payload.id : null;
  const parent = typeof payload.parent_thread_id === "string" ? payload.parent_thread_id : null;
  state.threadId = id;
  state.externalId = parent ?? id ?? state.externalId;
  state.role = parent || payload.thread_source === "subagent" || payload.thread_source === "guardian_review" ? "subagent" : "main";
  if (typeof payload.cwd === "string") state.cwd = payload.cwd;
  const git = (payload.git ?? null) as Json | null;
  if (git && typeof git.repository_url === "string") state.gitRemote = git.repository_url;
  if (typeof payload.subagent_history_start_ordinal === "number") state.historyStart = payload.subagent_history_start_ordinal;
}

function parsePayload(r: Json, payload: Json, ts: string, replay: boolean, state: CodexState, env: AdapterEnv): RecordOutput {
  switch (r.type) {
    case "compacted":
      return { events: [{ kind: "compaction", ts, tool: null, callId: null, dedupeKey: ordinalKey(r, state, "compacted") }], results: [] };
    case "event_msg":
      if (payload.type === "task_complete") {
        const turn = typeof payload.turn_id === "string" ? payload.turn_id : null;
        return { events: [{ kind: "assistant_end", ts, tool: null, callId: null, dedupeKey: turn ? `task_complete:${turn}` : null }], results: [] };
      }
      if (payload.type === "item_completed") return item((payload.item ?? {}) as Json, ts, replay, state, env);
      return EMPTY_OUTPUT;
    case "response_item":
      return responseItem(payload, ts, state, env);
    default:
      return EMPTY_OUTPUT;
  }
}

function ordinalKey(r: Json, state: CodexState, kind: string): string | null {
  return typeof r.ordinal === "number" && state.threadId ? `${state.threadId}:${r.ordinal}:${kind}` : null;
}

function item(it: Json, ts: string, replay: boolean, state: CodexState, env: AdapterEnv): RecordOutput {
  const id = typeof it.id === "string" ? it.id : null;
  switch (it.type) {
    case "CommandExecution": {
      if (!state.commandItems) {
        state.commandItems = true;
        // Commands before this one were read from the JavaScript; command items cover them too.
        if (state.fallbackEmitted) return { events: [], results: [], restart: true };
      }
      if (!id) return EMPTY_OUTPUT;
      const command = commandText(it.command);
      if (!command) return EMPTY_OUTPUT;
      const cwd = cwdOf(it.cwd) ?? state.cwd;
      const events = keyed(shellEvents(parseShellCommand(command, cwd, env.home), command, cwd, { ts, tool: "exec_command", callId: id, dedupeKey: null }, env), id);
      const output = typeof it.aggregated_output === "string" ? it.aggregated_output : "";
      return {
        events,
        results: [
          {
            callId: id,
            isError: it.status === "failed",
            text: output.slice(0, MAX_RESULT_TEXT),
            exitCode: typeof it.exit_code === "number" ? it.exit_code : null,
            readMeta: null,
            outputLines: lineCount(output),
          },
        ],
      };
    }
    case "FileChange": {
      const changes = (it.changes ?? {}) as Json;
      const events = Object.keys(changes).map(
        (path): EventDraft => ({ kind: "edit", ts, tool: "apply_patch", callId: id, path: env.realpath(path), via: "FileChange", dedupeKey: null }),
      );
      return { events: id ? keyed(events, id) : events, results: [] };
    }
    case "UserMessage": {
      const parts = Array.isArray(it.content) ? (it.content as Json[]) : [];
      const text = userTypedText(parts.filter((p) => p.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n"));
      if (!text.trim()) return EMPTY_OUTPUT;
      // Replayed parent history keeps the parent's rules; the subagent's own prompts are not the user's.
      if (state.role === "subagent" && !replay) return { events: [], results: [], filtered: "subagent_prompt" };
      const reason = classifyUserText(text);
      if (reason) return { events: [], results: [], filtered: reason };
      return { events: [{ kind: "user_message", ts, tool: null, callId: null, text, dedupeKey: id }], results: [] };
    }
    default:
      return EMPTY_OUTPUT;
  }
}

function responseItem(payload: Json, ts: string, state: CodexState, env: AdapterEnv): RecordOutput {
  const callId = typeof payload.call_id === "string" ? payload.call_id : null;
  switch (payload.type) {
    case "message": {
      const parts = Array.isArray(payload.content) ? (payload.content as Json[]) : [];
      const events: EventDraft[] = [];
      for (const part of parts) {
        const match = typeof part.text === "string" ? /<skill>\s*<name>([^<]+)<\/name>/.exec(part.text) : null;
        if (match) events.push({ kind: "skill_load", ts, tool: null, callId: null, name: match[1]!.trim(), via: "codex_skill", dedupeKey: null });
      }
      return { events: typeof payload.id === "string" ? keyed(events, payload.id) : events, results: [] };
    }
    case "custom_tool_call": {
      if (state.commandItems || !callId || typeof payload.input !== "string") return EMPTY_OUTPUT;
      if (payload.name === "exec") return fallback(state, callId, fallbackExecs(execCommandLiterals(payload.input), payload.input, callId, ts, state, env));
      if (payload.name === "apply_patch") return fallback(state, callId, patchEdits(payload.input, callId, ts, state, env));
      return EMPTY_OUTPUT;
    }
    case "function_call": {
      if (state.commandItems || !callId || !SHELL_FUNCTIONS.has(String(payload.name))) return EMPTY_OUTPUT;
      const args = safeJson(payload.arguments);
      const call: ExecCall = { cmd: args ? commandText(args.cmd ?? args.command) : null, workdir: args ? workdirOf(args.workdir) : undefined };
      return fallback(state, callId, fallbackExecs([call], String(payload.arguments ?? ""), callId, ts, state, env));
    }
    case "custom_tool_call_output":
    case "function_call_output": {
      if (!callId) return EMPTY_OUTPUT;
      const text = outputText(payload.output).slice(0, MAX_RESULT_TEXT);
      const failed = /^Script (failed|error)/.test(text);
      // A failed script is a tool error in every file; command items carry their own results.
      const events: EventDraft[] = failed ? [{ kind: "tool_error", ts, tool: "exec", callId, message: text.slice(0, 500), dedupeKey: `err:${callId}` }] : [];
      if (state.commandItems || !state.fallbackEmitted) return { events, results: [] };
      const exitMatch = /(?:Exit code:|"exit_code":|exited with code)\s*(-?\d+)/.exec(text);
      const exitCode = exitMatch ? Number(exitMatch[1]) : null;
      return { events, results: [{ callId, isError: failed || (exitCode ?? 0) !== 0, text, exitCode, readMeta: null, outputLines: null }] };
    }
    default:
      return EMPTY_OUTPUT;
  }
}

function fallback(state: CodexState, callId: string, events: EventDraft[]): RecordOutput {
  if (events.length > 0) state.fallbackEmitted = true;
  return { events: keyed(events, callId), results: [] };
}

/**
 * An `exec_command` call: `cmd` is null unless it is a literal string; `workdir` is undefined when
 * absent (the session cwd applies) and null when present but not a literal (the cwd is unknown).
 */
interface ExecCall {
  cmd: string | null;
  workdir: string | null | undefined;
}

const workdirOf = (value: unknown): string | null | undefined => (value === undefined ? undefined : typeof value === "string" ? value : null);

/** Events from `exec_command` calls found in an `exec` script or a direct shell function call. */
function fallbackExecs(
  calls: ExecCall[],
  source: string,
  callId: string,
  ts: string,
  state: CodexState,
  env: AdapterEnv,
): EventDraft[] {
  const events: EventDraft[] = [];
  const common = { ts, tool: "exec_command", callId, dedupeKey: null };
  for (const call of calls) {
    const cwd =
      call.workdir === undefined ? state.cwd : call.workdir === null ? null : isAbsolute(call.workdir) ? call.workdir : state.cwd && join(state.cwd, call.workdir);
    if (call.cmd === null) {
      events.push({ kind: "exec", ...common, command: source.slice(0, 4000), cwd, parsed: false });
    } else {
      events.push(...shellEvents(parseShellCommand(call.cmd, cwd, env.home), call.cmd, cwd, common, env));
    }
  }
  return events;
}

function patchEdits(patch: string, callId: string, ts: string, state: CodexState, env: AdapterEnv): EventDraft[] {
  const events: EventDraft[] = [];
  for (const match of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
    const raw = match[1]!.trim();
    const path = isAbsolute(raw) ? raw : state.cwd ? join(state.cwd, raw) : null;
    if (path) events.push({ kind: "edit", ts, tool: "apply_patch", callId, path: env.realpath(path), via: "apply_patch", dedupeKey: null });
  }
  return events;
}

const keyed = (events: EventDraft[], key: string) => events.map((event, i) => ({ ...event, dedupeKey: `${key}:${i}` }));

function commandText(command: unknown): string | null {
  if (typeof command === "string") return command || null;
  if (!Array.isArray(command) || !command.every((part) => typeof part === "string")) return null;
  if (command.length === 3 && (command[1] === "-lc" || command[1] === "-c")) return command[2] as string;
  return command.join(" ") || null;
}

function cwdOf(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  if (!value.startsWith("file://")) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return null;
  }
}

function outputText(output: unknown): string {
  if (typeof output === "string") {
    const parsed = safeJson(output);
    return parsed && typeof parsed.output === "string" ? parsed.output : output;
  }
  if (!Array.isArray(output)) return "";
  return (output as Json[]).filter((p) => typeof p.text === "string").map((p) => p.text as string).join("\n");
}

function safeJson(value: unknown): Json | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" ? (parsed as Json) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// `exec` JavaScript: literal `tools.exec_command({ cmd, workdir })` calls

/**
 * Finds `exec_command({...})` calls in Codex `exec` JavaScript. A value counts only when the whole
 * property value is one string literal (JSON-style objects, or `"…"`, `'…'`, and `` `…` `` without
 * `${}`); `"a" + b` is not. A non-literal `cmd` makes the call an unparsed exec.
 */
export function execCommandLiterals(js: string): ExecCall[] {
  const calls: ExecCall[] = [];
  for (const match of js.matchAll(/exec_command\s*\(\s*/g)) {
    const start = match.index + match[0].length;
    if (js[start] !== "{") {
      calls.push({ cmd: null, workdir: null });
      continue;
    }
    const end = objectEnd(js, start);
    const object = end < 0 ? null : js.slice(start, end + 1);
    const json = object ? safeJson(object) : null;
    if (json) {
      calls.push({ cmd: typeof json.cmd === "string" ? json.cmd : null, workdir: workdirOf(json.workdir) });
      continue;
    }
    calls.push({ cmd: object ? (propertyLiteral(object, "cmd") ?? null) : null, workdir: object ? propertyLiteral(object, "workdir") : null });
  }
  return calls;
}

function objectEnd(js: string, start: number): number {
  let depth = 0;
  for (let i = start; i < js.length; i++) {
    const c = js[i]!;
    if (c === '"' || c === "'" || c === "`") {
      i = stringEnd(js, i);
      if (i < 0) return -1;
    } else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

function stringEnd(js: string, start: number): number {
  const quote = js[start];
  for (let i = start + 1; i < js.length; i++) {
    if (js[i] === "\\") i++;
    else if (js[i] === quote) return i;
  }
  return -1;
}

/**
 * The property's literal string value; undefined when the property is absent, null when it is not
 * one literal. Shorthand (`{ cmd, workdir }`) and spread (`{ ...opts }`) properties are present but
 * dynamic: null.
 */
function propertyLiteral(object: string, key: string): string | null | undefined {
  const match = new RegExp(`(?:^|[{,\\s])["']?${key}["']?\\s*:\\s*`).exec(object);
  if (!match) {
    const shorthand = new RegExp(`[{,]\\s*${key}\\s*[,}]`).test(object);
    const spread = /[{,]\s*\.\.\./.test(object);
    return shorthand || spread ? null : undefined;
  }
  const start = match.index + match[0].length;
  const quote = object[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  const end = stringEnd(object, start);
  if (end < 0) return null;
  // The literal must be the whole value: `"git -C " + dir` is not a literal command.
  if (!/^\s*[,}]/.test(object.slice(end + 1))) return null;
  const body = object.slice(start + 1, end);
  if (quote === "`" && body.includes("${")) return null;
  // Decode escapes the same way for every quote style (template literals may hold raw newlines).
  const escaped = body
    .replace(/\\'/g, "'")
    .replace(/\\`/g, "`")
    .replace(/(?<!\\)"/g, '\\"')
    .replace(/[\u0000-\u001f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  try {
    return JSON.parse(`"${escaped}"`) as string;
  } catch {
    return null;
  }
}
