import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { parseShellCommand } from "../shell/parse.ts";
import type { AdapterEnv, EventDraft, TranscriptState } from "./adapter.ts";
import { shellEvents } from "./shell-events.ts";

/**
 * Antigravity conversations (best effort): SQLite databases with protobuf step payloads
 * (docs/ARCHITECTURE.md, Antigravity). Never opened in place.
 */

export const ANTIGRAVITY_PARSER_VERSION = 3;
const TOOL_CALL_STEP = 132;

export interface AntigravityConversation {
  state: TranscriptState;
  steps: Array<{ idx: number; events: EventDraft[] }>;
}

/** Copies the database (and its -wal) to a temp dir, reads the copy, and deletes it. */
/** `fallbackTs` dates steps whose payload carries no timestamp. */
export function readAntigravity(path: string, env: AdapterEnv, fallbackTs: string): AntigravityConversation {
  const dir = mkdtempSync(join(tmpdir(), "tripup-agy-"));
  try {
    const copy = join(dir, basename(path));
    copyFileSync(path, copy);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
    const db = new DatabaseSync(copy);
    try {
      return readConversation(db, basename(path, ".db"), env, fallbackTs);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readConversation(db: DatabaseSync, conversationId: string, env: AdapterEnv, fallbackTs: string): AntigravityConversation {
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name),
  );
  let cwd: string | null = null;
  if (tables.has("trajectory_metadata_blob")) {
    const row = db.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 1").get() as { data: Uint8Array | null } | undefined;
    const uri = row?.data ? findString(Buffer.from(row.data), (s) => s.startsWith("file:///")) : null;
    if (uri) cwd = fileURLToPath(uri);
  }
  const state: TranscriptState = { externalId: conversationId, role: "main", cwd, gitRemote: null };
  const steps: AntigravityConversation["steps"] = [];
  if (!tables.has("steps")) return { state, steps };
  const rows = db.prepare("SELECT idx, step_payload FROM steps WHERE step_type = ? ORDER BY idx").all(TOOL_CALL_STEP) as Array<{
    idx: number;
    step_payload: Uint8Array | null;
  }>;
  for (const row of rows) {
    if (!row.step_payload) continue;
    const call = parseToolCall(Buffer.from(row.step_payload), fallbackTs);
    if (!call) continue;
    const events = toolEvents(call, cwd, env).map((event, i) => ({ ...event, dedupeKey: `${conversationId}:${row.idx}:${i}` }));
    steps.push({ idx: row.idx, events });
  }
  return { state, steps };
}

interface ToolCall {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  ts: string;
}

function toolEvents(call: ToolCall, cwd: string | null, env: AdapterEnv): EventDraft[] {
  const common = { ts: call.ts, tool: call.name, callId: call.callId, dedupeKey: null };
  const str = (key: string) => (typeof call.args[key] === "string" && call.args[key] ? (call.args[key] as string) : null);
  const line = (key: string) => (typeof call.args[key] === "number" && (call.args[key] as number) > 0 ? Math.floor(call.args[key] as number) : null);
  switch (call.name) {
    case "view_file":
    case "read_file": {
      const path = str("AbsolutePath") ?? str("Path");
      if (!path) return [];
      const startLine = line("StartLine");
      const endLine = line("EndLine");
      const whole = startLine === null && endLine === null;
      return [
        {
          kind: "read",
          ...common,
          path: env.realpath(path),
          startLine: whole ? null : (startLine ?? 1),
          endLine,
          fromEnd: null,
          whole,
          exact: true,
          rangeShared: false,
          redirected: false,
          via: call.name,
        },
      ];
    }
    case "run_command": {
      const command = str("CommandLine");
      if (!command) return [];
      const commandCwd = str("Cwd") ?? cwd;
      return shellEvents(parseShellCommand(command, commandCwd, env.home), command, commandCwd, common, env);
    }
    case "grep_search":
    case "find_by_name": {
      const path = str("SearchPath") ?? str("SearchDirectory") ?? cwd;
      return path ? [{ kind: "search", ...common, path: env.realpath(path), pattern: str("Query") ?? str("Pattern"), via: call.name }] : [];
    }
    case "replace_file_content":
    case "write_to_file": {
      const path = str("TargetFile") ?? str("AbsolutePath");
      return path ? [{ kind: "edit", ...common, path: env.realpath(path), via: call.name }] : [];
    }
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Minimal protobuf walking

interface Field {
  no: number;
  varint?: number;
  bytes?: Buffer;
}

/** Decodes one protobuf message level; null when the bytes are not a well-formed message. */
function decode(buf: Buffer): Field[] | null {
  const fields: Field[] = [];
  let i = 0;
  const varint = (): number | null => {
    let result = 0;
    let shift = 0;
    while (i < buf.length && shift < 64) {
      const byte = buf[i++]!;
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
    }
    return null;
  };
  while (i < buf.length) {
    const key = varint();
    if (key === null || key === 0) return null;
    const no = Math.floor(key / 8);
    const wire = key % 8;
    if (wire === 0) {
      const value = varint();
      if (value === null) return null;
      fields.push({ no, varint: value });
    } else if (wire === 2) {
      const length = varint();
      if (length === null || i + length > buf.length) return null;
      fields.push({ no, bytes: buf.subarray(i, i + length) });
      i += length;
    } else if (wire === 1) {
      i += 8;
    } else if (wire === 5) {
      i += 4;
    } else {
      return null;
    }
  }
  return i === buf.length ? fields : null;
}

/** Depth-first search over nested messages; returns the first non-null `visit` result. */
function walk<T>(buf: Buffer, visit: (fields: Field[]) => T | null, depth = 0): T | null {
  if (depth > 8) return null;
  const fields = decode(buf);
  if (!fields) return null;
  const found = visit(fields);
  if (found !== null) return found;
  for (const field of fields) {
    if (field.bytes && field.bytes.length > 1) {
      const nested = walk(field.bytes, visit, depth + 1);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function findString(buf: Buffer, test: (value: string) => boolean): string | null {
  return walk(buf, (fields) => {
    for (const field of fields) {
      if (!field.bytes) continue;
      const value = field.bytes.toString("utf8");
      if (test(value) && !value.includes("�")) return value;
    }
    return null;
  });
}

const MIN_EPOCH = 1_500_000_000;
const MAX_EPOCH = 2_500_000_000;

/** A step payload's tool call: a message `{1: "call_…", 2: name, 3: JSON args}`, timed by the first Timestamp. */
export function parseToolCall(payload: Buffer, fallbackTs: string): ToolCall | null {
  const seconds = walk(payload, (fields) => {
    const first = fields[0];
    return fields.length <= 2 && first?.no === 1 && first.varint !== undefined && first.varint > MIN_EPOCH && first.varint < MAX_EPOCH
      ? first.varint
      : null;
  });
  return walk(payload, (fields) => {
    const get = (no: number) => fields.find((field) => field.no === no)?.bytes?.toString("utf8");
    const callId = get(1);
    const name = get(2);
    const json = get(3);
    if (!callId?.startsWith("call_") || !name || !/^[a-z_]+$/.test(name) || !json?.startsWith("{")) return null;
    try {
      const args = JSON.parse(json) as Record<string, unknown>;
      return { callId, name, args, ts: seconds === null ? fallbackTs : new Date(seconds * 1000).toISOString() };
    } catch {
      return null;
    }
  });
}
