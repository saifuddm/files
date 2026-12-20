/**
 * Live end-to-end eval of fix generation and repeated-correction detection with the signed-in
 * `claude` and `codex` CLIs, on this Mac's real agent logs.
 *
 * Reads ~/.claude, ~/.codex, ~/.gemini and the real projects; never writes there (the provider CLIs
 * themselves run with the real HOME so they stay signed in). Fixes are generated, applied, and
 * reverted only on temp copies: the projects and skills involved in the trip-ups are copied to a temp
 * dir, and the sessions that produced the trip-ups are copied into a temp HOME with every path to the
 * real projects and skills rewritten to the copies, so ingest finds the same trip-ups there.
 *
 * Phases (all by default):
 *   setup   only build the copies and check the trip-ups are detected there (no provider calls).
 *   fix     each trip-up × provider × run: generate through the core API, apply to the copy, score
 *           (valid, scoped, resolves, consistency), revert; then the other provider judges each fix blind.
 *   robust  a generation with a tiny timeout (fails, no file changes); a generation cancelled by
 *           closing the core (no orphan claude/codex process).
 *   detect  repeated_correction with detect = claude, then codex, over the sessions of one project
 *           with the most correction candidates; dumps clusters and their source messages to label.
 *
 *   pnpm --filter @tripup/core eval:live [--phases fix,robust,detect] [--providers claude,codex]
 *     [--runs 2] [--cases <id,…>] [--member <skill dir>] [--detect-sessions 8] [--detect-project Backbone] [--detect-external <session id,…>]
 *     [--out <dir>] [--keep]
 *   pnpm --filter @tripup/core eval:live --from <results.json> --labels <labels.json>   # merge cluster labels, rewrite the report
 *   pnpm --filter @tripup/core eval:live --rescore <results.json>   # score a --keep run again with the current checks (no provider calls)
 *
 * Labels file: { "<provider>": { "<cluster rule>": { "real": true, "note": "…" } } }.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { z } from "zod";
import { createApiClient, scopeKey, type ApiClient, type FixChangeView, type ProviderId, type TripupDetail } from "@tripup/contracts";
import { markdownSections } from "../src/catalog/markdown.ts";
import { correctionCandidates } from "../src/detect/corrections.ts";
import { loadSessionEvents } from "../src/detect/run.ts";
import { openDatabase, startCore, type Core, type Db } from "../src/index.ts";
import { createProviders, generateJson, OLLAMA_URL, type Provider, type Providers } from "../src/providers/index.ts";

// ---------------------------------------------------------------------------------------------
// Options

const args = process.argv.slice(2);
const option = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1]! : fallback;
};
const REAL_HOME = homedir();
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const OUT_DIR = resolve(option("--out", join(REPO_ROOT, ".amp", "in", "evals")));
const PHASES = new Set(option("--phases", "fix,robust,detect").split(","));
const PROVIDERS = option("--providers", "claude,codex").split(",") as ProviderId[];
const RUNS = Number(option("--runs", "2"));
const CASE_FILTER = option("--cases", "").split(",").filter(Boolean);
const DETECT_SESSIONS = Number(option("--detect-sessions", "8"));
const DETECT_PROJECT = option("--detect-project", "Backbone");
/** Restrict detection to these sessions (agent session IDs), e.g. to rerun only the sessions a prompt change affects. */
const DETECT_EXTERNAL = option("--detect-external", "").split(",").filter(Boolean);
const BACKBONE_MEMBER = option("--member", "");
const KEEP = args.includes("--keep");
/** Recent sessions copied into the fix eval's HOME so unused_skill sees 20+ sessions in its window. */
const RECENT_SESSIONS = 25;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

// ---------------------------------------------------------------------------------------------
// Provider calls: every generate() is recorded; a timeout override drives the robustness case.

interface CallRecord {
  provider: ProviderId;
  role: string;
  purpose: string;
  model: string;
  ms: number;
  ok: boolean;
  error: string | null;
  /** Calls made by the ingest worker (detect) are not wrapped; their latency comes from detected_at. */
  approximate?: boolean;
}
const calls: CallRecord[] = [];
let purpose = "setup";
let timeoutOverride: number | null = null;

function countedProviders(providers: Providers): Providers {
  const wrap = (provider: Provider): Provider => ({
    ...provider,
    async generate(request) {
      const sent = timeoutOverride === null ? request : { ...request, timeoutMs: timeoutOverride };
      const started = performance.now();
      const record = { provider: provider.id, role: request.role, purpose, model: request.model };
      try {
        const reply = await provider.generate(sent);
        calls.push({ ...record, ms: Math.round(performance.now() - started), ok: true, error: null });
        return reply;
      } catch (error) {
        calls.push({ ...record, ms: Math.round(performance.now() - started), ok: false, error: errorText(error).slice(0, 300) });
        throw error;
      }
    },
  });
  return { claude: wrap(providers.claude), codex: wrap(providers.codex), ollama: wrap(providers.ollama) };
}

// ---------------------------------------------------------------------------------------------
// File snapshots

interface FileState {
  hash: string;
  text: string | null;
}

/** Every file under the roots (symlinks as their target, `.git` skipped), by absolute path. */
function snapshot(roots: string[]): Map<string, FileState> {
  const out = new Map<string, FileState>();
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.name === ".git") continue;
      if (entry.isSymbolicLink()) out.set(path, { hash: `link:${readlinkSync(path)}`, text: null });
      else if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const bytes = readFileSync(path);
        out.set(path, { hash: sha(bytes), text: bytes.length < 1_000_000 ? bytes.toString("utf8") : null });
      }
    }
  };
  for (const root of roots) walk(root);
  return out;
}

function changedPaths(a: Map<string, FileState>, b: Map<string, FileState>): string[] {
  const paths = new Set([...a.keys(), ...b.keys()]);
  return [...paths].filter((p) => a.get(p)?.hash !== b.get(p)?.hash).sort();
}

/** Protected files: global and project skills and instructions (session logs are appended to by live agents, so they are not hashed). */
function protectedHashes(): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  const walk = (dir: string) => {
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.name === "node_modules") continue;
      let stats;
      try {
        stats = statSync(path);
      } catch {
        out[path] = "broken-link";
        continue;
      }
      if (stats.isDirectory()) walk(path);
      else if (stats.isFile()) out[path] = sha(readFileSync(path));
    }
  };
  const projects = [join(REAL_HOME, "Documents", "appear", "Backbone"), join(REAL_HOME, "Documents", "personal", "wedding")];
  for (const dir of [
    join(REAL_HOME, ".agents"),
    join(REAL_HOME, ".claude", "skills"),
    join(REAL_HOME, ".codex", "skills"),
    join(REAL_HOME, ".gemini", "config"),
    ...projects.flatMap((p) => [join(p, ".agents", "skills"), join(p, ".claude", "skills")]),
  ])
    walk(dir);
  for (const file of [
    join(REAL_HOME, ".claude", "CLAUDE.md"),
    join(REAL_HOME, ".claude", "settings.json"),
    join(REAL_HOME, ".codex", "AGENTS.md"),
    join(REAL_HOME, ".codex", "config.toml"),
    ...projects.flatMap((p) => [join(p, "AGENTS.md"), join(p, "CLAUDE.md")]),
  ]) {
    if (existsSync(file)) out[file] = sha(readFileSync(file));
  }
  return out;
}

const claudeProjectDirs = () => {
  try {
    return readdirSync(join(REAL_HOME, ".claude", "projects"));
  } catch {
    return [];
  }
};

// ---------------------------------------------------------------------------------------------
// Processes

interface Proc {
  pid: number;
  pgid: number;
  command: string;
}

function processes(): Proc[] {
  const text = execFileSync("ps", ["-axo", "pid=,pgid=,command="], { encoding: "utf8", maxBuffer: 32 << 20 });
  return text
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), pgid: Number(m[2]), command: m[3]! }));
}

/** A provider generation process: claude's structured-output call or codex exec writing into the run dir. */
function isProviderProcess(proc: Proc, provider: ProviderId, runDir: string): boolean {
  if (provider === "claude") return /--json-schema/.test(proc.command) && /--no-session-persistence/.test(proc.command);
  return /codex/.test(proc.command) && proc.command.includes(runDir);
}

// ---------------------------------------------------------------------------------------------
// Front matter (a deliberately small YAML subset: the keys skills use)

function parseFrontMatter(text: string): { ok: boolean; error: string | null; fields: Record<string, string> } {
  const lines = text.split(/\r?\n/);
  const fields: Record<string, string> = {};
  const fail = (error: string) => ({ ok: false, error, fields });
  if (lines[0]?.trim() !== "---") return fail("no front matter");
  const end = lines.findIndex((line, i) => i > 0 && line.trim() === "---");
  if (end < 0) return fail("front matter is not closed");
  let current: string | null = null;
  let block = false;
  for (const line of lines.slice(1, end)) {
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    const key = /^([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(line);
    if (key) {
      current = key[1]!;
      let value = (key[2] ?? "").trim();
      block = /^[|>][-+]?$/.test(value);
      if (block) {
        fields[current] = "";
        continue;
      }
      if (value.startsWith('"')) {
        if (!/^"(?:[^"\\]|\\.)*"$/.test(value)) return fail(`${current}: unterminated double-quoted string`);
        try {
          value = JSON.parse(value) as string;
        } catch {
          return fail(`${current}: bad escape in double-quoted string`);
        }
      } else if (value.startsWith("'")) {
        if (!/^'(?:[^']|'')*'$/.test(value)) return fail(`${current}: unterminated single-quoted string`);
        value = value.slice(1, -1).replaceAll("''", "'");
      } else if (/:\s/.test(value) || /\s#/.test(value) || /^[&*!%@`]/.test(value)) {
        return fail(`${current}: plain value contains ": " or " #" or starts with a YAML indicator (quote it)`);
      }
      fields[current] = value;
      continue;
    }
    if (current && /^\s+\S/.test(line)) {
      const more = line.trim();
      if (!block && (/:\s/.test(more) || /\s#/.test(more))) return fail(`${current}: continuation line contains ": " or " #"`);
      fields[current] = fields[current] ? `${fields[current]}${block ? "\n" : " "}${more}` : more;
      continue;
    }
    return fail(`unparseable line: ${line.slice(0, 80)}`);
  }
  if (!fields.name?.trim()) return fail("no name");
  if (!fields.description?.trim()) return fail("no description");
  return { ok: true, error: null, fields };
}

// ---------------------------------------------------------------------------------------------
// Links in a skill's markdown

/** Relative file references in a skill's markdown files that point nowhere, as "file → target". */
function brokenLinks(files: Map<string, FileState>, skillDir: string): Set<string> {
  const broken = new Set<string>();
  const exists = (path: string) => files.has(path) || [...files.keys()].some((p) => p.startsWith(path + sep)) || existsSync(path);
  for (const [path, state] of files) {
    if (!path.startsWith(skillDir + sep) || !path.endsWith(".md") || state.text === null) continue;
    const targets = new Set<string>();
    for (const m of state.text.matchAll(/\]\(([^)\s]+)\)/g)) targets.add(m[1]!);
    // Bare or backticked relative paths with a directory part: `references/x.md`, ./scripts/y.sh
    for (const m of state.text.matchAll(/(?:^|[\s`'"(])((?:\.{1,2}\/)?(?:[\w.-]+\/)+[\w.-]+\.(?:md|sh|ts|js|py|json|css|html|txt))(?=$|[\s`'"),:;])/gm)) targets.add(m[1]!);
    for (const raw of targets) {
      const target = raw.split("#")[0]!;
      if (!target || /^[a-z]+:/i.test(target) || target.startsWith("~") || target.includes("*") || target.includes("<")) continue;
      if (isAbsolute(target)) continue;
      if (!exists(resolve(dirname(path), target)) && !exists(resolve(skillDir, target))) broken.add(`${relative(skillDir, path)} → ${target}`);
    }
  }
  return broken;
}

function headingsRemoved(before: string, after: string): string[] {
  const left = markdownSections(before).map((s) => `${"#".repeat(s.level)} ${s.title}`);
  const right = markdownSections(after).map((s) => `${"#".repeat(s.level)} ${s.title}`);
  const remaining = [...right];
  return left.filter((h) => {
    const i = remaining.indexOf(h);
    if (i < 0) return true;
    remaining.splice(i, 1);
    return false;
  });
}

function diffLineCount(changes: FixChangeView[]): number {
  return changes.reduce((sum, change) => sum + change.diff.split("\n").filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---")).length, 0);
}

// ---------------------------------------------------------------------------------------------
// Trip-up cases

interface CaseDef {
  id: string;
  detector: "missing_file" | "reread_loop" | "unused_skill";
  /** Project name; null for global. */
  project: string | null;
  /** Finding subject: exact, or a substring for reread_loop (its subject is the document path). */
  subject: string;
  /** unused_skill: the skill (directory basename) fixed as the roll-up's member; "" = the first member. */
  member?: string;
}

const CASES: CaseDef[] = [
  { id: "wedding/ui-typography missing_file", detector: "missing_file", project: "wedding", subject: ".agents/skills/ui-typography" },
  { id: "Backbone/supabase missing_file", detector: "missing_file", project: "Backbone", subject: ".agents/skills/supabase-postgres-best-practices" },
  { id: "Backbone/unslop reread_loop", detector: "reread_loop", project: "Backbone", subject: "/.agents/skills/unslop/SKILL.md" },
  { id: "Backbone unused_skill member", detector: "unused_skill", project: "Backbone", subject: "unused-skills", member: BACKBONE_MEMBER },
  { id: "global/find-skills unused_skill", detector: "unused_skill", project: null, subject: "unused-skills", member: "find-skills" },
].filter((c) => CASE_FILTER.length === 0 || CASE_FILTER.some((f) => c.id.includes(f))) as CaseDef[];

interface RealSelection {
  projects: Array<{ name: string; root: string }>;
  /** Source files of the sessions to copy into the fix eval's HOME. */
  fixFiles: string[];
  fixSessions: { tripup: number[]; recent: number[] };
  /** The real roll-up member chosen for the Backbone unused_skill case (project-relative). */
  backboneMember: string | null;
  realMembers: Record<string, string[]>;
  detect: { project: string; sessions: Array<{ id: number; agent: string; external_id: string; candidates: number; files: string[] }> };
  scanSeconds: number;
}

const files = (db: Db, sessionIds: number[]) =>
  sessionIds.length === 0
    ? []
    : (db.prepare(`SELECT path FROM source_files WHERE session_id IN (${sessionIds.join(",")}) ORDER BY path`).all() as Array<{ path: string }>).map((r) => r.path);

/** Ingests the real logs into a temp data dir (no providers) and picks the sessions both evals copy. */
async function selectFromRealLogs(root: string): Promise<RealSelection> {
  const started = performance.now();
  const core = await startCore({ home: REAL_HOME, dataDir: join(root, "real-data") }, { initialSweep: false, watch: false, intervalMs: 0, classify: false, publish: false });
  try {
    await core.ingest.sweep();
    const db = core.db;
    const projects = db.prepare("SELECT name, root FROM projects").all() as Array<{ name: string; root: string }>;
    const tripupSessions = new Set<number>();
    const realMembers: Record<string, string[]> = {};
    let backboneMember: string | null = null;
    for (const c of CASES) {
      const rows = db
        .prepare(
          `SELECT f.session_id, f.subject, f.data FROM findings f LEFT JOIN projects p ON p.id = f.scope_project_id
           WHERE f.detector = ? AND f.applicable = 1 AND ${c.project === null ? "f.scope_project_id IS NULL" : "p.name = ?"}`,
        )
        .all(...[c.detector, ...(c.project === null ? [] : [c.project])]) as Array<{ session_id: number | null; subject: string; data: string | null }>;
      const matching = rows.filter((r) => (c.detector === "reread_loop" ? r.subject.endsWith(c.subject) : r.subject === c.subject));
      if (matching.length === 0) throw new Error(`the real logs have no ${c.detector} trip-up for ${c.id}`);
      for (const r of matching) if (r.session_id !== null) tripupSessions.add(r.session_id);
      realMembers[c.id] = [...new Set(matching.flatMap((r) => ((r.data ? JSON.parse(r.data) : {}) as { members?: string[] }).members ?? []))];
      if (c.detector === "unused_skill" && c.project !== null) {
        const members = realMembers[c.id]!.sort();
        backboneMember = (c.member ? members.find((m) => basename(m) === c.member) : members[0]) ?? null;
        if (!backboneMember) throw new Error(`no unused member ${c.member} in ${c.id}`);
      }
    }
    // Recent main-checkout sessions so unused_skill sees 20+ sessions in its 30-day window.
    const now = Date.now();
    const recent = (
      db
        .prepare(
          `SELECT s.id FROM sessions s JOIN projects p ON p.id = s.project_id
           WHERE p.name = 'Backbone' AND s.cwd = p.root AND s.agent = 'claude' AND s.started_at >= ? AND s.last_event_at <= ?
             AND (SELECT sum(size) FROM source_files f WHERE f.session_id = s.id) < 3000000
           ORDER BY s.started_at DESC LIMIT ?`,
        )
        .all(new Date(now - 28 * 86_400_000).toISOString(), new Date(now - 2 * 3_600_000).toISOString(), RECENT_SESSIONS) as Array<{ id: number }>
    ).map((r) => r.id);

    // Detection: the project's sessions with the most correction candidates.
    const candidates = (
      db
        .prepare(
          `SELECT DISTINCT s.id, s.agent, s.external_id FROM sessions s JOIN projects p ON p.id = s.project_id JOIN events e ON e.session_id = s.id
           WHERE p.name = ? AND s.project_status = 'resolved' AND e.kind = 'user_message' AND s.last_event_at <= ?`,
        )
        .all(DETECT_PROJECT, new Date(now - 2 * 3_600_000).toISOString()) as Array<{ id: number; agent: string; external_id: string }>
    )
      .filter((s) => DETECT_EXTERNAL.length === 0 || DETECT_EXTERNAL.includes(s.external_id))
      .map((s) => ({ ...s, candidates: correctionCandidates(loadSessionEvents(db, s.id)).length }))
      .filter((s) => s.candidates > 0)
      .sort((a, b) => b.candidates - a.candidates || b.id - a.id)
      .slice(0, DETECT_SESSIONS)
      .map((s) => ({ ...s, files: files(db, [s.id]) }));

    const tripup = [...tripupSessions];
    return {
      projects,
      fixFiles: files(db, [...tripup, ...recent]),
      fixSessions: { tripup, recent },
      backboneMember,
      realMembers,
      detect: { project: DETECT_PROJECT, sessions: candidates },
      scanSeconds: Math.round((performance.now() - started) / 100) / 10,
    };
  } finally {
    await core.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Temp copies

/** A project's instruction documents and skills, with a minimal `.git` so it resolves as a project. Times are kept (unused_skill reads SKILL.md birth times). */
function copyProject(realRoot: string, dest: string) {
  mkdirSync(join(dest, ".git"), { recursive: true });
  writeFileSync(join(dest, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(dest, ".git", "config"), "[core]\n\tbare = false\n");
  for (const rel of ["AGENTS.md", "CLAUDE.md", ".agents/skills", ".claude/skills"]) {
    const src = join(realRoot, rel);
    if (!existsSync(src)) continue;
    mkdirSync(dirname(join(dest, rel)), { recursive: true });
    cpSync(src, join(dest, rel), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, filter: (p) => basename(p) !== ".DS_Store" && basename(p) !== "node_modules" });
  }
}

/** Copies a session log under `home` at the same relative path; `.zst` is decompressed; `remap` rewrites paths. */
function copyLog(path: string, home: string, remap: ((text: string) => string) | null) {
  const rel = relative(REAL_HOME, path);
  if (!rel.startsWith(".claude") && !rel.startsWith(".codex")) return;
  const zst = path.endsWith(".zst");
  const dest = join(home, remap && zst ? rel.slice(0, -4) : rel);
  mkdirSync(dirname(dest), { recursive: true });
  const bytes = readFileSync(path);
  if (remap) writeFileSync(dest, remap((zst ? zstdDecompressSync(bytes) : bytes).toString("utf8")));
  else writeFileSync(dest, bytes);
  const stats = statSync(path);
  utimesSync(dest, stats.atime, stats.mtime);
}

function birthPreserved(real: string, copy: string) {
  const a = statSync(real).birthtimeMs;
  const b = statSync(copy).birthtimeMs;
  return { real: new Date(a).toISOString(), copy: new Date(b).toISOString(), preserved: Math.abs(a - b) < 2000 };
}

// ---------------------------------------------------------------------------------------------
// Fix eval

interface FoundCase {
  def: CaseDef;
  detected: boolean;
  note: string | null;
  key: string | null;
  member: string | null;
  detail: TripupDetail | null;
  /** The project copy's root (null for global). */
  root: string | null;
  /** Files a fix for this case may change. */
  allowed: string[];
  /** The skill directory the case is about. */
  skillDir: string | null;
  promptChars: Record<string, number>;
}

interface Generation {
  caseId: string;
  provider: ProviderId;
  run: number;
  proposalId: number | null;
  model: string | null;
  latencyMs: number;
  status: string;
  error: string | null;
  rawOutput: string | null;
  kind: string | null;
  summary: string | null;
  rationale: string | null;
  changes: FixChangeView[];
  score?: Score;
  judge?: JudgeScore | null;
}

interface Score {
  valid: { ok: boolean; schemaValid: boolean; editsMatched: boolean; applied: boolean | null; applyError: string | null; revertExact: boolean | null; textOnly: boolean };
  scoped: { ok: boolean; changed: string[]; outside: string[]; linesChanged: number; headingsRemoved: Record<string, string[]> } | null;
  resolves: Record<string, unknown> & { ok: boolean | null };
}

interface JudgeScore {
  judge: ProviderId;
  correctness: number;
  minimality: number;
  wouldMerge: number;
  comment: string;
}

async function findCases(client: ApiClient, backboneMember: string | null, copies: Map<string, string>, home: string): Promise<FoundCase[]> {
  const scopes = await client.scopes();
  const tripups = await client.tripups();
  const found: FoundCase[] = [];
  for (const def of CASES) {
    const scope = def.project === null ? scopes.find((s) => s.key === "global") : scopes.find((s) => s.label === def.project);
    const root = def.project === null ? null : (copies.get(def.project) ?? null);
    const base: FoundCase = { def, detected: false, note: null, key: null, member: null, detail: null, root, allowed: [], skillDir: null, promptChars: {} };
    const tripup = tripups.find(
      (t) => scope && scopeKey(t.scope) === scope.key && t.detector === def.detector && (def.detector === "reread_loop" ? t.subject.endsWith(def.subject) : t.subject === def.subject),
    );
    if (!tripup) {
      found.push({ ...base, note: `not detected in the copy (scope ${scope?.key ?? "missing"})` });
      continue;
    }
    const detail = await client.tripup(tripup.key);
    let member: string | null = null;
    let skillDir: string | null = null;
    let allowed: string[] = [];
    if (def.detector === "unused_skill") {
      const want = def.project === null ? def.member! : basename(backboneMember!);
      member = detail.members.find((m) => basename(m) === want) ?? null;
      if (!member) {
        found.push({ ...base, key: tripup.key, detail, note: `${want} is not a member of the copy's roll-up (${detail.members.length} members)` });
        continue;
      }
      skillDir = def.project === null ? member : join(root!, member);
      // The prompt also shows the scope's instruction documents: a doc_edit pointer there is a rung of the ladder.
      allowed = def.project === null ? [skillDir] : [skillDir, join(root!, "AGENTS.md"), join(root!, "CLAUDE.md")];
    } else if (def.detector === "missing_file") {
      skillDir = join(root!, def.subject);
      allowed = [skillDir];
    } else {
      skillDir = dirname(detail.document!.path);
      allowed = [skillDir, join(root!, "AGENTS.md"), join(root!, "CLAUDE.md")];
    }
    const underCopies = (detail.document?.path ?? skillDir).startsWith(root ?? home);
    found.push({ ...base, detected: true, key: tripup.key, member, detail, skillDir, allowed, note: underCopies ? null : `document is not under the copy: ${detail.document?.path}` });
  }
  return found;
}

async function generateAndWait(client: ApiClient, c: FoundCase, provider: ProviderId, run: number): Promise<Generation> {
  const started = performance.now();
  const base = { caseId: c.def.id, provider, run };
  try {
    let proposal = await client.generateFix(c.key!, undefined, c.member ?? undefined);
    while (proposal.status === "generating") {
      await sleep(1000);
      proposal = await client.fix(proposal.id);
    }
    return {
      ...base,
      proposalId: proposal.id,
      model: proposal.model,
      latencyMs: Math.round(performance.now() - started),
      status: proposal.status,
      error: proposal.error,
      rawOutput: proposal.rawOutput?.slice(0, 6000) ?? null,
      kind: proposal.kind,
      summary: proposal.summary,
      rationale: proposal.rationale,
      changes: proposal.changes,
    };
  } catch (error) {
    return { ...base, proposalId: null, model: null, latencyMs: Math.round(performance.now() - started), status: "error", error: errorText(error), rawOutput: null, kind: null, summary: null, rationale: null, changes: [] };
  }
}

/** Applies the fix to the copy, scores it, and reverts it; the copy must come back byte for byte. */
async function scoreGeneration(client: ApiClient, gen: Generation, c: FoundCase, roots: string[]): Promise<Score> {
  if (gen.status !== "ready") {
    const error = gen.error ?? "";
    return {
      valid: {
        ok: false,
        schemaValid: !/does not match the schema|not JSON|no structured output|no final message/i.test(error) && gen.status !== "error",
        editsMatched: !/oldText|occurs|exactly once|overlap/i.test(error),
        applied: null,
        applyError: null,
        revertExact: null,
        textOnly: false,
      },
      scoped: null,
      resolves: { ok: null },
    };
  }
  const textOnly = gen.kind === "hook" || gen.kind === "lint_rule";
  const before = snapshot(roots);
  let applied: boolean | null = null;
  let applyError: string | null = null;
  if (!textOnly) {
    try {
      await client.applyFix(gen.proposalId!);
      applied = true;
    } catch (error) {
      applied = false;
      applyError = errorText(error);
    }
  }
  const after = snapshot(roots);
  let revertExact: boolean | null = null;
  if (applied) {
    try {
      await client.revertFix(gen.proposalId!);
    } catch (error) {
      applyError = `revert failed: ${errorText(error)}`;
    }
    const reverted = snapshot(roots);
    revertExact = changedPaths(before, reverted).length === 0;
    await client.scan(); // let the catalog settle before the next apply
  }

  const changed = changedPaths(before, after);
  const isAllowed = (p: string) => c.allowed.some((a) => p === a || p.startsWith(a + sep));
  const removedHeadings: Record<string, string[]> = {};
  for (const p of changed) {
    const a = before.get(p)?.text;
    const b = after.get(p)?.text;
    if (p.endsWith(".md") && a && b !== undefined && b !== null) {
      const gone = headingsRemoved(a, b);
      if (gone.length) removedHeadings[p] = gone;
    }
  }
  const outside = changed.filter((p) => !isAllowed(p));
  const scoped = { ok: applied === true && outside.length === 0 && Object.keys(removedHeadings).length === 0, changed, outside, linesChanged: diffLineCount(gen.changes), headingsRemoved: removedHeadings };

  const resolves = applied ? resolvesCheck(c, gen, before, after) : { ok: textOnly ? false : null, note: textOnly ? "text-only fix (not applied)" : "not applied" };
  return {
    valid: { ok: applied === true && revertExact === true, schemaValid: true, editsMatched: true, applied, applyError, revertExact, textOnly },
    scoped,
    resolves,
  };
}

function resolvesCheck(c: FoundCase, gen: Generation, before: Map<string, FileState>, after: Map<string, FileState>): Score["resolves"] {
  const skillDir = c.skillDir!;
  const inSkill = (snap: Map<string, FileState>) => [...snap].filter(([p]) => p.startsWith(skillDir + sep));
  if (c.def.detector === "missing_file") {
    // Named by its path relative to the skill, or to the naming file's directory (as Tripup's missingLinks reads links).
    const mentions = (snap: Map<string, FileState>, member: string) => {
      const rel = relative(skillDir, join(c.root!, member));
      return inSkill(snap).some(([p, s]) => {
        const fileDir = dirname(relative(skillDir, p));
        return s.text?.includes(rel) || (fileDir !== "." && s.text?.includes(relative(fileDir, rel)));
      });
    };
    const members = c.detail!.members.map((m) => {
      const abs = join(c.root!, m);
      const linkedBefore = mentions(before, m);
      const existsAfter = after.has(abs);
      const referencedAfter = mentions(after, m);
      return { member: m, linkedBefore, existsAfter, referencedAfter, resolved: existsAfter || !referencedAfter };
    });
    const brokenBefore = brokenLinks(before, skillDir);
    const brokenAfter = brokenLinks(after, skillDir);
    const newBroken = [...brokenAfter].filter((l) => !brokenBefore.has(l));
    const skillMd = join(skillDir, "SKILL.md");
    const listed = (snap: Map<string, FileState>) => {
      const text = snap.get(skillMd)?.text ?? "";
      const others = inSkill(snap).filter(([p]) => p !== skillMd && p.endsWith(".md") && !basename(p).startsWith("_") && !["README.md", "AGENTS.md", "CLAUDE.md"].includes(basename(p)));
      return others.length ? Math.round((others.filter(([p]) => text.includes(relative(skillDir, p)) || text.includes(basename(p))).length / others.length) * 100) / 100 : null;
    };
    return {
      ok: members.every((m) => m.resolved) && newBroken.length === 0,
      members,
      allGuessed: members.every((m) => !m.linkedBefore),
      newBrokenLinks: newBroken,
      skillMdListsFiles: { before: listed(before), after: listed(after) },
    };
  }
  if (c.def.detector === "unused_skill") {
    const skillMd = join(skillDir, "SKILL.md");
    const a = parseFrontMatter(before.get(skillMd)?.text ?? "");
    const b = parseFrontMatter(after.get(skillMd)?.text ?? "");
    const changed = a.fields.description !== b.fields.description;
    return {
      ok: changed && b.ok && a.fields.name === b.fields.name,
      descriptionChanged: changed,
      frontMatterValid: b.ok,
      frontMatterError: b.error,
      nameKept: a.fields.name === b.fields.name,
      descriptionBefore: a.fields.description ?? null,
      descriptionAfter: b.fields.description ?? null,
    };
  }
  // reread_loop: record what the fix does; the judge rates it.
  const added = gen.changes.flatMap((ch) => ch.diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"))).join("\n");
  return {
    ok: null,
    kind: gen.kind,
    targets: gen.changes.map((ch) => ch.path),
    mentionsRereading: /re-?read|read (it|this|the skill|SKILL\.md)? ?once|already (read|loaded)|again|cache|keep .* in (context|mind)/i.test(added),
  };
}

function consistency(gens: Generation[]) {
  const ready = gens.filter((g) => g.status === "ready");
  if (ready.length < 2) return { comparable: false, sameKind: null, targetOverlap: null, kinds: gens.map((g) => g.kind) };
  const sets = ready.map((g) => new Set(g.changes.map((ch) => ch.path)));
  const [a, b] = sets as [Set<string>, Set<string>];
  const union = new Set([...a, ...b]);
  const shared = [...a].filter((p) => b.has(p)).length;
  return { comparable: true, sameKind: ready.every((g) => g.kind === ready[0]!.kind), targetOverlap: union.size ? Math.round((shared / union.size) * 100) / 100 : 1, kinds: gens.map((g) => g.kind) };
}

// ---------------------------------------------------------------------------------------------
// Blind judge: the other provider rates each fix 1–5

const JudgeOutput = z.strictObject({
  scores: z.array(
    z.strictObject({
      id: z.string(),
      correctness: z.number().int(),
      minimality: z.number().int(),
      wouldMerge: z.number().int(),
      comment: z.string(),
    }),
  ),
});

function judgePrompt(items: Array<{ id: string; gen: Generation; c: FoundCase }>, shorten: (text: string) => string): string {
  const blocks = items.map(({ id, gen, c }) => {
    const d = c.detail!;
    const evidence = d.evidence
      .slice(0, 5)
      .map((e, i) => `${i + 1}. ${e.action}${e.excerpt ? `\n   result: ${e.excerpt.replaceAll("\n", "\n   ")}` : ""}`)
      .join("\n");
    const skillFiles =
      c.skillDir && c.def.detector === "missing_file"
        ? readdirSync(c.skillDir, { recursive: true, withFileTypes: true })
            .filter((e) => e.isFile())
            .map((e) => relative(c.skillDir!, join(e.parentPath, e.name)))
            .sort()
            .join(", ")
        : null;
    return shorten(`<fix id="${id}">
Trip-up: ${d.title}
Detector: ${d.detector}. ${d.explanation}
${c.member ? `Skill being fixed: ${c.member}\n` : d.members.length ? `Members: ${d.members.join(", ")}\n` : ""}${skillFiles ? `Files the skill has (before the fix): ${skillFiles}\n` : ""}Evidence:
${evidence || "(none: a scope-level finding)"}

Proposed fix (${gen.kind}): ${gen.summary}
Rationale: ${gen.rationale}
Diff:
${gen.changes.map((ch) => ch.diff).join("\n")}
</fix>`);
  });
  return `You review fixes that a tool proposed for the instructions coding agents read (AGENTS.md, CLAUDE.md, skills). Each fix answers a "trip-up" found in the developer's agent session logs. Rate each fix independently on a 1–5 scale:

- correctness: does the change address the trip-up the evidence shows, without introducing errors (for example pointing at files that do not exist, or making instructions wrong)? 1 = does not address it or is wrong; 3 = partly; 5 = fully addresses it.
- minimality: is the change as small and scoped as the problem needs, in the document's own style, keeping unrelated content? 1 = sprawling or destructive; 3 = some unnecessary changes; 5 = minimal.
- wouldMerge: as the maintainer of these instructions, would you merge it as is? 1 = no; 3 = with changes; 5 = yes, as is.

Return one score object per fix, with id copied from the <fix> tag, and a one or two sentence comment that names the main reason for the scores.

${blocks.join("\n\n")}`;
}

async function judge(providers: Providers, judgeId: ProviderId, items: Array<{ id: string; gen: Generation; c: FoundCase }>, shorten: (text: string) => string) {
  if (items.length === 0) return { ok: true, error: null as string | null, ms: 0 };
  const provider = providers[judgeId];
  const model = (await provider.defaultModel("fix"))!;
  const started = performance.now();
  try {
    const { value } = await generateJson(provider, { prompt: judgePrompt(items, shorten), schema: JudgeOutput, model, effort: "medium", role: "fix" });
    const clamp = (n: number) => Math.max(1, Math.min(5, n));
    for (const item of items) {
      const s = value.scores.find((x) => x.id === item.id);
      item.gen.judge = s ? { judge: judgeId, correctness: clamp(s.correctness), minimality: clamp(s.minimality), wouldMerge: clamp(s.wouldMerge), comment: s.comment } : null;
    }
    return { ok: true, error: null, ms: Math.round(performance.now() - started) };
  } catch (error) {
    return { ok: false, error: errorText(error), ms: Math.round(performance.now() - started) };
  }
}

// ---------------------------------------------------------------------------------------------
// Robustness

async function robustTimeout(client: ApiClient, c: FoundCase, provider: ProviderId, roots: string[], runDir: string) {
  await client.updateSettings({ fix: { provider, model: null } });
  const before = snapshot(roots);
  const procsBefore = new Set(processes().map((p) => p.pid));
  purpose = "robust-timeout";
  timeoutOverride = 100;
  const gen = await generateAndWait(client, c, provider, 0);
  timeoutOverride = null;
  await sleep(2000);
  const leftover = processes().filter((p) => !procsBefore.has(p.pid) && isProviderProcess(p, provider, runDir));
  const changed = changedPaths(before, snapshot(roots));
  return {
    provider,
    timeoutMs: 100,
    status: gen.status,
    error: gen.error,
    rawOutputRecorded: gen.rawOutput !== null,
    attempts: calls.filter((x) => x.purpose === "robust-timeout" && x.provider === provider).length,
    filesChanged: changed,
    leftoverProcesses: leftover.map((p) => p.command.slice(0, 120)),
    ok: gen.status === "failed" && /timed out/i.test(gen.error ?? "") && changed.length === 0 && leftover.length === 0,
  };
}

/** Starts a generation, waits until its CLI runs, closes the core, and looks for survivors of the CLI's process group. */
async function robustCancel(core: Core, c: FoundCase, provider: ProviderId, roots: string[], runDir: string) {
  const client = createApiClient({ baseUrl: core.url, token: core.info.token });
  await client.updateSettings({ fix: { provider, model: null } });
  const before = snapshot(roots);
  const procsBefore = new Set(processes().map((p) => p.pid));
  purpose = "robust-cancel";
  const proposal = await client.generateFix(c.key!, undefined, c.member ?? undefined);
  let seen: Proc[] = [];
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    seen = processes().filter((p) => !procsBefore.has(p.pid) && isProviderProcess(p, provider, runDir));
    if (seen.length > 0) break;
    await sleep(200);
  }
  await sleep(3000); // the model call is in flight
  const groups = new Set(seen.map((p) => p.pgid));
  const inGroups = processes().filter((p) => groups.has(p.pgid));
  const closeStarted = performance.now();
  await core.close();
  const closeMs = Math.round(performance.now() - closeStarted);
  await sleep(2000);
  const orphans = processes().filter((p) => groups.has(p.pgid) || seen.some((s) => s.pid === p.pid));
  const db = openDatabase(join(core.info.dataDir, "tripup.db"), { readOnly: true });
  const row = db.prepare("SELECT status, error FROM fix_proposals WHERE id = ?").get(proposal.id) as { status: string; error: string | null };
  db.close();
  const changed = changedPaths(before, snapshot(roots));
  return {
    provider,
    cliSeen: seen.length > 0,
    processGroupBeforeClose: inGroups.map((p) => `${p.pid} ${p.command.slice(0, 100)}`),
    closeMs,
    orphans: orphans.map((p) => `${p.pid} ${p.command.slice(0, 120)}`),
    proposalStatus: row.status,
    proposalError: row.error,
    filesChanged: changed,
    ok: seen.length > 0 && orphans.length === 0 && row.status === "failed" && /interrupted/.test(row.error ?? "") && changed.length === 0,
  };
}

// ---------------------------------------------------------------------------------------------
// Detection eval (repeated_correction)

interface DetectCluster {
  rule: string;
  sessions: number;
  rules: string[];
  messages: Array<{ sessionId: number; key: string; text: string }>;
  label?: { real: boolean; note: string } | null;
}

interface DetectResult {
  provider: ProviderId;
  model: string | null;
  sessions: number;
  candidatesSent: number;
  sessionsWithCandidates: number;
  classified: number;
  failed: number;
  failures: Array<{ sessionId: number; error: string; raw: string | null }>;
  corrections: Array<{ sessionId: number; key: string; rule: string; text: string; label?: { real: boolean; note: string } | null }>;
  clusters: DetectCluster[];
  tripups: number;
  classifyScanMs: number;
  perCallMs: number[];
  precision?: number | null;
  /** Share of classified corrections labeled a real, reusable correction (meaningful when there are few clusters). */
  correctionPrecision?: number | null;
}

async function detectEval(root: string, provider: ProviderId, selection: RealSelection): Promise<DetectResult> {
  const home = join(root, `detect-${provider}-home`);
  for (const s of selection.detect.sessions) for (const f of s.files) copyLog(f, home, null);
  const modelsCache = join(REAL_HOME, ".codex", "models_cache.json");
  if (existsSync(modelsCache)) {
    mkdirSync(join(home, ".codex"), { recursive: true });
    cpSync(modelsCache, join(home, ".codex", "models_cache.json"));
  }
  const core = await startCore({ home, dataDir: join(root, `detect-${provider}-data`) }, { initialSweep: false, watch: false, intervalMs: 0, publish: false });
  try {
    const client = createApiClient({ baseUrl: core.url, token: core.info.token });
    await client.updateSettings({ detect: { provider, model: null } });
    await client.scan(); // ingest; classification waits for the acknowledgement
    const scope = (await client.scopes()).find((s) => s.label === selection.detect.project);
    if (!scope) throw new Error(`project ${selection.detect.project} not found in the detect copy`);
    const preview = await client.detectPrompt(scope.key);
    await client.acknowledge("detect", scope.key, { provider: preview.provider, shape: preview.shape });
    const started = performance.now();
    const startedIso = new Date().toISOString();
    await client.scan();
    const classifyScanMs = Math.round(performance.now() - started);
    const db = core.db;
    const sessions = db.prepare("SELECT id FROM sessions WHERE project_id = ?").all(scope.scope.kind === "project" ? scope.scope.projectId : -1) as Array<{ id: number }>;
    const textOf = (key: string) => {
      const row = db.prepare("SELECT data FROM events WHERE dedupe_key = ?").get(key) as { data: string } | undefined;
      return row ? String((JSON.parse(row.data) as { text?: string }).text ?? "") : "";
    };
    let candidatesSent = 0;
    let sessionsWithCandidates = 0;
    for (const s of sessions) {
      const n = correctionCandidates(loadSessionEvents(db, s.id)).length;
      candidatesSent += n;
      if (n > 0) sessionsWithCandidates++;
    }
    const detections = db
      .prepare("SELECT session_id, error, raw_output, detected_at FROM session_detections WHERE detector = 'repeated_correction' AND detected_at >= ? ORDER BY detected_at")
      .all(startedIso) as Array<{ session_id: number; error: string | null; raw_output: string | null; detected_at: string }>;
    const withCalls = detections.filter((d) => d.raw_output !== null || d.error !== null);
    let previous = Date.parse(startedIso);
    const perCallMs = withCalls.map((d) => {
      const at = Date.parse(d.detected_at);
      const ms = at - previous;
      previous = at;
      return ms;
    });
    for (const [i, d] of withCalls.entries()) {
      calls.push({ provider, role: "detect", purpose: "detect", model: preview.model ?? "?", ms: perCallMs[i]!, ok: d.error === null, error: d.error, approximate: true });
      if (d.error !== null) calls.push({ provider, role: "detect", purpose: "detect (retry)", model: preview.model ?? "?", ms: 0, ok: false, error: d.error, approximate: true });
    }
    const corrections = (db.prepare("SELECT session_id, message_key, rule FROM corrections ORDER BY session_id").all() as Array<{ session_id: number; message_key: string; rule: string }>).map(
      (r) => ({ sessionId: r.session_id, key: r.message_key, rule: r.rule, text: textOf(r.message_key).slice(0, 600) }),
    );
    const findings = db.prepare("SELECT session_id, subject, event_ids, data FROM findings WHERE detector = 'repeated_correction'").all() as Array<{ session_id: number; subject: string; event_ids: string; data: string }>;
    const bySubject = new Map<string, DetectCluster>();
    for (const f of findings) {
      const cluster = bySubject.get(f.subject) ?? { rule: f.subject, sessions: 0, rules: [], messages: [] };
      cluster.sessions++;
      cluster.rules.push(...((JSON.parse(f.data) as { rules?: string[] }).rules ?? []));
      for (const eventId of JSON.parse(f.event_ids) as number[]) {
        const e = db.prepare("SELECT dedupe_key, data FROM events WHERE id = ?").get(eventId) as { dedupe_key: string; data: string };
        cluster.messages.push({ sessionId: f.session_id, key: e.dedupe_key, text: String((JSON.parse(e.data) as { text?: string }).text ?? "").slice(0, 600) });
      }
      cluster.rules = [...new Set(cluster.rules)];
      bySubject.set(f.subject, cluster);
    }
    return {
      provider,
      model: preview.model,
      sessions: sessions.length,
      candidatesSent,
      sessionsWithCandidates,
      classified: detections.filter((d) => d.error === null && d.raw_output !== null).length,
      failed: detections.filter((d) => d.error !== null).length,
      failures: detections.filter((d) => d.error !== null).map((d) => ({ sessionId: d.session_id, error: d.error!, raw: d.raw_output?.slice(0, 2000) ?? null })),
      corrections,
      clusters: [...bySubject.values()],
      tripups: bySubject.size,
      classifyScanMs,
      perCallMs,
    };
  } finally {
    await core.close();
  }
}

/** Message-level agreement (corrections on the same candidate messages) and cluster-level agreement (clusters sharing a message). */
function detectAgreement(results: DetectResult[]) {
  const [a, b] = results;
  if (!a || !b) return null;
  const ka = new Set(a.corrections.map((c) => c.key));
  const kb = new Set(b.corrections.map((c) => c.key));
  const both = [...ka].filter((k) => kb.has(k)).length;
  const clusterKeys = (r: DetectResult) => r.clusters.map((c) => new Set(c.messages.map((m) => m.key)));
  const ca = clusterKeys(a);
  const cb = clusterKeys(b);
  const matched = ca.filter((set) => cb.some((other) => [...set].some((k) => other.has(k)))).length;
  return {
    messages: { [a.provider]: ka.size, [b.provider]: kb.size, both, jaccard: ka.size + kb.size - both ? Math.round((both / (ka.size + kb.size - both)) * 100) / 100 : null },
    clusters: { [a.provider]: ca.length, [b.provider]: cb.length, [`${a.provider} clusters sharing a message with a ${b.provider} cluster`]: matched },
  };
}

// ---------------------------------------------------------------------------------------------
// Phases

const shortener = (copies: Map<string, string>, home: string) => (text: string) =>
  [...copies].reduce((t, [name, copy]) => t.split(copy).join(`<${name} repo>`), text).split(home).join("~");

const shortenChanges = (g: Generation, shorten: (text: string) => string): Generation => ({ ...g, changes: g.changes.map((ch) => ({ ...ch, path: shorten(ch.path), diff: shorten(ch.diff) })) });

async function ensureAck(client: ApiClient, c: FoundCase, provider: ProviderId) {
  await client.updateSettings({ fix: { provider, model: null } });
  const preview = await client.fixPrompt(c.key!, undefined, c.member ?? undefined);
  c.promptChars[provider] = preview.prompt.length;
  if (!preview.acknowledged) await client.acknowledge("fix", scopeKey(preview.scope), { provider: preview.provider, shape: preview.shape });
}

async function fixAndRobustPhases(root: string, selection: RealSelection, results: Record<string, unknown>) {
  const home = join(root, "fix-home");
  const copies = new Map<string, string>();
  const needed = new Set(CASES.flatMap((c) => (c.project ? [c.project] : [])));
  needed.add("Backbone"); // the recent sessions run there
  for (const name of needed) {
    const real = selection.projects.find((p) => p.name === name);
    if (!real) throw new Error(`no project ${name} in the real logs`);
    copyProject(real.root, join(root, "projects", name));
    copies.set(name, join(root, "projects", name));
  }
  const findSkills = join(REAL_HOME, ".agents", "skills", "find-skills");
  cpSync(findSkills, join(home, ".agents", "skills", "find-skills"), { recursive: true, preserveTimestamps: true, dereference: true });
  const remaps: Array<[string, string]> = [...copies].map(([name, copy]): [string, string] => [selection.projects.find((p) => p.name === name)!.root, copy]);
  remaps.push([join(REAL_HOME, ".agents", "skills"), join(home, ".agents", "skills")]);
  remaps.sort((a, b) => b[0].length - a[0].length);
  const remap = (text: string) => remaps.reduce((t, [from, to]) => t.split(from).join(to), text);
  for (const f of selection.fixFiles) copyLog(f, home, remap);
  const shorten = shortener(copies, home);
  results.backboneMember = selection.backboneMember;
  results.copies = {
    projects: Object.fromEntries(copies),
    home,
    logFiles: selection.fixFiles.length,
    sessions: selection.fixSessions,
    birthTimes: {
      findSkills: birthPreserved(join(findSkills, "SKILL.md"), join(home, ".agents", "skills", "find-skills", "SKILL.md")),
      ...(selection.backboneMember
        ? { backboneMember: birthPreserved(join(selection.projects.find((p) => p.name === "Backbone")!.root, selection.backboneMember, "SKILL.md"), join(copies.get("Backbone")!, selection.backboneMember, "SKILL.md")) }
        : {}),
    },
  };

  const dataDir = join(root, "fix-data");
  const runDir = join(dataDir, "provider-run");
  const providers = countedProviders(createProviders({ home: REAL_HOME, runDir, ollamaUrl: OLLAMA_URL }));
  const open = () => startCore({ home, dataDir }, { providers, classify: false, initialSweep: false, watch: false, intervalMs: 0, publish: false });
  let core = await open();
  try {
    let client = createApiClient({ baseUrl: core.url, token: core.info.token });
    await client.scan();
    const found = await findCases(client, selection.backboneMember, copies, home);
    results.cases = found.map((c) => ({
      id: c.def.id,
      detected: c.detected,
      note: c.note,
      key: c.key,
      member: c.member,
      document: c.detail?.document?.path ?? null,
      members: c.detail?.members.length && c.def.detector !== "unused_skill" ? c.detail.members : undefined,
      realMembers: c.def.detector === "unused_skill" ? undefined : selection.realMembers[c.def.id],
      evidence: c.detail?.evidence.length ?? 0,
    }));
    const ready = found.filter((c) => c.detected && c.note === null);
    const roots = [...copies.values(), join(home, ".agents")];
    const pristine = snapshot(roots);

    if (PHASES.has("fix")) {
      const generations: Generation[] = [];
      for (const provider of PROVIDERS) {
        for (const c of ready) await ensureAck(client, c, provider);
        purpose = `fix-${provider}`;
        for (let run = 1; run <= RUNS; run++) {
          console.error(`generating: ${provider} run ${run} (${ready.length} trip-ups in parallel)`);
          generations.push(...(await Promise.all(ready.map((c) => generateAndWait(client, c, provider, run)))));
        }
      }
      for (const gen of generations) {
        const c = ready.find((x) => x.def.id === gen.caseId)!;
        gen.score = await scoreGeneration(client, gen, c, roots);
      }
      const leftAfterScoring = changedPaths(pristine, snapshot(roots));
      const judges: Record<string, unknown> = {};
      for (const judgeId of PROVIDERS) {
        const items = generations.filter((g) => g.provider !== judgeId && g.status === "ready").map((gen, i) => ({ id: `F${i + 1}`, gen, c: ready.find((x) => x.def.id === gen.caseId)! }));
        purpose = `judge-${judgeId}`;
        console.error(`judging: ${judgeId} rates ${items.length} fixes`);
        judges[judgeId] = { fixes: items.length, ...(await judge(providers, judgeId, items, shorten)) };
      }
      results.fix = {
        generations: generations.map((g) => shortenChanges(g, shorten)),
        consistency: Object.fromEntries(
          ready.flatMap((c) => PROVIDERS.map((p) => [`${p} · ${c.def.id}`, consistency(generations.filter((g) => g.caseId === c.def.id && g.provider === p))])),
        ),
        judges,
        copyRestoredAfterScoring: leftAfterScoring.length === 0,
        copyLeftChanged: leftAfterScoring,
      };
    }

    if (PHASES.has("robust")) {
      const target = ready[0];
      if (!target) throw new Error("no detected case for the robustness checks");
      const robust: Record<string, unknown> = {};
      await ensureAck(client, target, "claude");
      robust.timeout = await robustTimeout(client, target, "claude", roots, runDir);
      const cancels = [];
      for (const provider of PROVIDERS) {
        await ensureAck(client, target, provider);
        console.error(`cancel: ${provider}`);
        cancels.push(await robustCancel(core, target, provider, roots, runDir));
        core = await open();
        client = createApiClient({ baseUrl: core.url, token: core.info.token });
      }
      robust.cancel = cancels;
      robust.copyUnchanged = changedPaths(pristine, snapshot(roots)).length === 0;
      results.robust = robust;
    }
  } finally {
    await core.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Report

function fmt(n: number | null, digits = 1) {
  return n === null ? "–" : n.toFixed(digits);
}

function renderReport(r: Record<string, any>): string {
  const lines: string[] = [];
  lines.push(`# Tripup live eval ${r.stamp}`, "");
  lines.push(`Providers: ${r.options.providers.join(", ")} (default models). Runs per trip-up: ${r.options.runs}. Provider calls: ${r.callTotals.total} (${Object.entries(r.callTotals.byPurpose).map(([k, v]) => `${k} ${v}`).join(", ")}).`, "");
  if (r.cases) {
    lines.push("## Trip-ups in the copies", "", "| Case | Detected | Member | Note |", "|---|---|---|---|");
    for (const c of r.cases) lines.push(`| ${c.id} | ${c.detected ? "yes" : "no"} | ${c.member ? basename(c.member) : "–"} | ${c.note ?? ""} |`);
    lines.push("");
  }
  if (r.fix) {
    const gens = r.fix.generations as Generation[];
    lines.push("## Fix eval", "", "Per provider × trip-up over the runs: valid (schema, edits matched, applied, revert exact), scoped (allowed targets only, no headings removed), resolves (detector check), blind judge by the other provider (correctness / minimality / would-merge, mean), latency mean.", "");
    lines.push("| Provider | Trip-up | Kinds | Valid | Scoped | Resolves | Lines changed | Judge C/M/W | Latency s |", "|---|---|---|---|---|---|---|---|---|");
    const caseIds = [...new Set(gens.map((g) => g.caseId))];
    for (const provider of r.options.providers as ProviderId[]) {
      for (const caseId of caseIds) {
        const gs = gens.filter((g) => g.provider === provider && g.caseId === caseId);
        if (!gs.length) continue;
        const count = (f: (g: Generation) => boolean | null | undefined) => `${gs.filter((g) => f(g) === true).length}/${gs.length}`;
        const resolves = gs.some((g) => g.score?.resolves.ok !== null && g.score?.resolves.ok !== undefined) ? count((g) => g.score?.resolves.ok as boolean) : "n/a";
        const judged = gs.map((g) => g.judge).filter((j): j is JudgeScore => !!j);
        const judge = judged.length ? `${fmt(mean(judged.map((j) => j.correctness)))}/${fmt(mean(judged.map((j) => j.minimality)))}/${fmt(mean(judged.map((j) => j.wouldMerge)))}` : "–";
        lines.push(
          `| ${provider} | ${caseId} | ${gs.map((g) => g.kind ?? g.status).join(", ")} | ${count((g) => g.score?.valid.ok)} | ${count((g) => g.score?.scoped?.ok)} | ${resolves} | ${gs.map((g) => g.score?.scoped?.linesChanged ?? "–").join(", ")} | ${judge} | ${fmt(mean(gs.map((g) => g.latencyMs / 1000)), 0)} |`,
        );
      }
    }
    lines.push("", "### Failures and notes", "");
    for (const g of gens) {
      const notes: string[] = [];
      if (g.status !== "ready") notes.push(`${g.status}: ${g.error}`);
      if (g.score?.valid.applyError) notes.push(`apply: ${g.score.valid.applyError}`);
      if (g.score?.scoped?.outside.length) notes.push(`changed outside allowed targets: ${g.score.scoped.outside.join(", ")}`);
      if (g.score?.scoped && Object.keys(g.score.scoped.headingsRemoved).length) notes.push(`headings removed: ${JSON.stringify(g.score.scoped.headingsRemoved)}`);
      const res = g.score?.resolves as Record<string, any> | undefined;
      if (res?.newBrokenLinks?.length) notes.push(`new broken links: ${res.newBrokenLinks.join("; ")}`);
      if (res?.members) for (const m of res.members) if (!m.resolved) notes.push(`still references missing ${m.member}`);
      if (res && res.frontMatterValid === false) notes.push(`front matter: ${res.frontMatterError}`);
      if (res && "mentionsRereading" in res) notes.push(`reread fix targets ${res.targets.map((t: string) => basename(dirname(t)) + "/" + basename(t)).join(", ")}; mentions re-reading: ${res.mentionsRereading}`);
      if (g.judge) notes.push(`judge (${g.judge.judge}): ${g.judge.comment}`);
      if (notes.length) lines.push(`- **${g.provider} run ${g.run} · ${g.caseId}** (${g.kind ?? g.status}): ${g.summary ?? ""}`, ...notes.map((n) => `  - ${n}`));
    }
    lines.push("", "### Consistency (run 1 vs run 2)", "", "| Provider · trip-up | Same kind | Target overlap | Kinds |", "|---|---|---|---|");
    for (const [k, v] of Object.entries(r.fix.consistency as Record<string, any>)) lines.push(`| ${k} | ${v.sameKind ?? "–"} | ${v.targetOverlap ?? "–"} | ${v.kinds.join(", ")} |`);
    lines.push("", `Judge calls: ${Object.entries(r.fix.judges as Record<string, any>).map(([k, v]) => `${k} rated ${v.fixes} fixes (${v.ok ? "ok" : `failed: ${v.error}`}, ${fmt(v.ms / 1000, 0)} s)`).join("; ")}. Copies restored byte for byte after scoring: ${r.fix.copyRestoredAfterScoring}.`, "");
  }
  if (r.robust) {
    const t = r.robust.timeout;
    lines.push("## Robustness", "");
    lines.push(`- Tiny timeout (${t.provider}, ${t.timeoutMs} ms): status ${t.status}, error "${t.error}", ${t.attempts} attempts, files changed ${t.filesChanged.length}, leftover processes ${t.leftoverProcesses.length} → ${t.ok ? "PASS" : "FAIL"}`);
    for (const c of r.robust.cancel) lines.push(`- Cancel by closing the core (${c.provider}): CLI seen ${c.cliSeen} (${c.processGroupBeforeClose.length} processes in its group), close took ${c.closeMs} ms, orphans ${c.orphans.length}, proposal ${c.proposalStatus} ("${c.proposalError}"), files changed ${c.filesChanged.length} → ${c.ok ? "PASS" : "FAIL"}`);
    lines.push("");
  }
  if (r.detect) {
    lines.push("## Detection eval (repeated_correction)", "", `Project ${r.detect.project}, ${r.detect.sessions} sessions with the most correction candidates.`, "");
    lines.push("| Provider | Model | Candidates sent | Sessions sent | Corrections | Clusters (trip-ups) | Failures | Scan s | Mean call s | Cluster precision | Correction precision |", "|---|---|---|---|---|---|---|---|---|---|---|");
    for (const d of r.detect.results as DetectResult[]) {
      const labeled = d.clusters.filter((c) => c.label);
      const precision = d.clusters.length === 0 ? "n/a (no clusters)" : labeled.length ? `${labeled.filter((c) => c.label!.real).length}/${labeled.length}` : "unlabeled";
      const labeledCorrections = d.corrections.filter((c) => c.label);
      const correctionPrecision = labeledCorrections.length ? `${labeledCorrections.filter((c) => c.label!.real).length}/${labeledCorrections.length}` : "unlabeled";
      lines.push(
        `| ${d.provider} | ${d.model} | ${d.candidatesSent} | ${d.sessionsWithCandidates} | ${d.corrections.length} | ${d.tripups} | ${d.failed} | ${fmt(d.classifyScanMs / 1000, 0)} | ${fmt(mean(d.perCallMs.map((x) => x / 1000)), 0)} | ${precision} | ${correctionPrecision} |`,
      );
    }
    lines.push("", `Agreement: ${JSON.stringify(r.detect.agreement)}`, "");
    for (const d of r.detect.results as DetectResult[]) {
      lines.push(`### ${d.provider} clusters`, "");
      for (const c of d.clusters) {
        lines.push(`- **${c.rule}** (${c.sessions} sessions)${c.label ? ` — label: ${c.label.real ? "real" : "not real"}${c.label.note ? `: ${c.label.note}` : ""}` : ""}`);
        for (const m of c.messages) lines.push(`  - s${m.sessionId}: “${m.text.replaceAll("\n", " ").slice(0, 200)}”`);
      }
      if (!d.clusters.length) lines.push("(none)");
      lines.push("", `${d.provider} corrections:`);
      for (const c of d.corrections) lines.push(`- s${c.sessionId} ${c.label ? (c.label.real ? "✓" : "✗") : "?"} ${c.rule}${c.label?.note ? ` — ${c.label.note}` : ""}`);
      if (d.failures.length) lines.push("", `Failures: ${d.failures.map((f) => `s${f.sessionId}: ${f.error}`).join("; ")}`);
      lines.push("");
    }
  }
  lines.push("## Protected folders", "", `${r.protected.files} files hashed before and after (global and project skills, instructions, settings). Changed: ${r.protected.changed.length}, added: ${r.protected.added.length}, removed: ${r.protected.removed.length}.`);
  if (r.protected.newClaudeProjectDirs.length) lines.push(`New dirs the claude CLI created under ~/.claude/projects (its per-cwd memory folder for the provider run dirs): ${r.protected.newClaudeProjectDirs.join(", ")}`);
  lines.push("");
  return lines.join("\n");
}

function callTotals() {
  const byPurpose: Record<string, number> = {};
  for (const c of calls) byPurpose[c.purpose] = (byPurpose[c.purpose] ?? 0) + 1;
  return { total: calls.length, byPurpose, byProvider: { claude: calls.filter((c) => c.provider === "claude").length, codex: calls.filter((c) => c.provider === "codex").length } };
}

// ---------------------------------------------------------------------------------------------
// Main

/**
 * Scores a kept run's proposals again (apply, check, revert on the kept copies) with the current
 * checks, without provider calls: the run must have been made with --keep.
 */
async function rescore(file: string) {
  const results = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  const copies = new Map(Object.entries(results.copies.projects as Record<string, string>));
  const home = results.copies.home as string;
  const dataDir = join(results.root as string, "fix-data");
  if (!existsSync(dataDir)) throw new Error(`${dataDir} is gone: rescoring needs a run made with --keep`);
  const before = calls.length;
  const core = await startCore(
    { home, dataDir },
    { providers: countedProviders(createProviders({ home: REAL_HOME, runDir: join(dataDir, "provider-run"), ollamaUrl: OLLAMA_URL })), classify: false, initialSweep: false, watch: false, intervalMs: 0, publish: false },
  );
  try {
    const client = createApiClient({ baseUrl: core.url, token: core.info.token });
    await client.scan();
    const found = await findCases(client, results.backboneMember ?? null, copies, home);
    const roots = [...copies.values(), join(home, ".agents")];
    const pristine = snapshot(roots);
    const shorten = shortener(copies, home);
    const generations = results.fix.generations as Generation[];
    for (const [i, gen] of generations.entries()) {
      const c = found.find((x) => x.def.id === gen.caseId);
      if (!c?.detected || gen.proposalId === null) continue;
      const full = { ...gen, changes: (await client.fix(gen.proposalId)).changes };
      generations[i] = shortenChanges({ ...full, score: await scoreGeneration(client, full, c, roots) }, shorten);
    }
    const left = changedPaths(pristine, snapshot(roots));
    results.fix.copyRestoredAfterScoring = left.length === 0;
    results.fix.copyLeftChanged = left;
    results.fix.rescoredAt = new Date().toISOString();
  } finally {
    await core.close();
  }
  if (calls.length !== before) throw new Error("rescoring made provider calls");
  writeFileSync(file, JSON.stringify(results, null, 2));
  writeFileSync(file.replace(/\.json$/, ".md"), renderReport(results));
  console.log(`rescored ${file}`);
}

if (args.includes("--rescore")) {
  await rescore(resolve(option("--rescore", "")));
  process.exit(0);
}

if (args.includes("--from")) {
  const from = resolve(option("--from", ""));
  const results = JSON.parse(readFileSync(from, "utf8")) as Record<string, any>;
  const labels = JSON.parse(readFileSync(resolve(option("--labels", "")), "utf8")) as Record<string, Record<string, { real: boolean; note: string }>>;
  for (const d of (results.detect?.results ?? []) as DetectResult[]) {
    for (const c of d.clusters) c.label = labels[d.provider]?.[c.rule] ?? null;
    for (const c of d.corrections) c.label = labels[d.provider]?.[c.rule] ?? null;
    const labeled = d.clusters.filter((c) => c.label);
    d.precision = labeled.length ? labeled.filter((c) => c.label!.real).length / labeled.length : null;
    const labeledCorrections = d.corrections.filter((c) => c.label);
    d.correctionPrecision = labeledCorrections.length ? labeledCorrections.filter((c) => c.label!.real).length / labeledCorrections.length : null;
  }
  writeFileSync(from, JSON.stringify(results, null, 2));
  writeFileSync(from.replace(/\.json$/, ".md"), renderReport(results));
  console.log(`labels merged into ${from} and ${from.replace(/\.json$/, ".md")}`);
  process.exit(0);
}

mkdirSync(OUT_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const root = realpathSync(mkdtempSync(join(tmpdir(), "tripup-eval-")));
const protectedBefore = protectedHashes();
const dirsBefore = new Set(claudeProjectDirs());
const results: Record<string, any> = { stamp, root, options: { phases: [...PHASES], providers: PROVIDERS, runs: RUNS, detectSessions: DETECT_SESSIONS, detectProject: DETECT_PROJECT, cases: CASES.map((c) => c.id) } };
let failure: unknown = null;
try {
  console.error(`temp root: ${root}`);
  const selection = await selectFromRealLogs(root);
  results.realScanSeconds = selection.scanSeconds;
  console.error(`real logs scanned in ${selection.scanSeconds} s; ${selection.fixFiles.length} log files for the fix eval, ${selection.detect.sessions.length} sessions for detection`);
  if (PHASES.has("fix") || PHASES.has("robust") || PHASES.has("setup")) await fixAndRobustPhases(root, selection, results);
  if (PHASES.has("detect")) {
    const detect: DetectResult[] = [];
    for (const provider of PROVIDERS) {
      console.error(`detect: ${provider}`);
      detect.push(await detectEval(root, provider, selection));
    }
    results.detect = { project: selection.detect.project, sessions: selection.detect.sessions.length, selected: selection.detect.sessions.map(({ files: _, ...s }) => s), results: detect, agreement: detectAgreement(detect) };
  }
} catch (error) {
  failure = error;
  results.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
  const after = protectedHashes();
  results.protected = {
    files: Object.keys(protectedBefore).length,
    changed: Object.keys(protectedBefore).filter((p) => p in after && after[p] !== protectedBefore[p]),
    added: Object.keys(after).filter((p) => !(p in protectedBefore)),
    removed: Object.keys(protectedBefore).filter((p) => !(p in after)),
    newClaudeProjectDirs: claudeProjectDirs().filter((d) => !dirsBefore.has(d)),
  };
  results.calls = calls;
  results.callTotals = callTotals();
  const base = join(OUT_DIR, `live-${stamp}`);
  writeFileSync(`${base}.json`, JSON.stringify(results, null, 2));
  writeFileSync(`${base}.md`, renderReport(results));
  console.log(`results: ${base}.json\nreport: ${base}.md`);
  if (!KEEP) rmSync(root, { recursive: true, force: true });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
