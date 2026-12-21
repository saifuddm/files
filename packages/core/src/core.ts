import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseScopeKey, SweepStats, type CoreEvent, type CoreInfo, type CoreStatus, type FileKind, type ProviderId, type Scope } from "@tripup/contracts";
import { openDatabase, type Db } from "./db/open.ts";
import { CoreError } from "./errors.ts";
import { FixService } from "./fixes/service.ts";
import { getFollowup, listFollowups } from "./followup/query.ts";
import { startIngest, type IngestOptions, type IngestService } from "./ingest/service.ts";
import { acquireCoreLock } from "./lock.ts";
import { DB_FILE_NAME, providerRunDir, type CorePaths } from "./paths.ts";
import { createProviders, OLLAMA_URL, type Providers } from "./providers/index.ts";
import { removeCoreInfo, writeCoreInfo } from "./core-info.ts";
import { createApiServer, DEFAULT_ALLOWED_ORIGINS, type Handlers } from "./server/http.ts";
import { SettingsStore } from "./settings.ts";
import { getTripup, listScopes, listTripups } from "./tripups/query.ts";
import { documentUsage } from "./tripups/usage.ts";
import { fileUsage } from "./tripups/files.ts";

export const CORE_VERSION = "0.2.0";

export interface CoreOptions extends Omit<IngestOptions, "onStart" | "onSweep" | "onProgress" | "onError"> {
  /** Run a sweep as soon as the core is up. Default true. */
  initialSweep?: boolean;
  /** Test seam: providers for fix generation on the main thread. */
  providers?: Providers;
  /** Every change the core broadcasts on /v1/events, for in-process callers. */
  onEvent?: (event: CoreEvent) => void;
  /**
   * Write core.json so the CLI, `tripup mcp`, and the app find and use this core. Default true. A
   * command-scoped core (the CLI's in-process core) passes false: it closes when its command ends,
   * so nothing else may rely on it; others wait for its lock instead (`holdCore`, `withCore`).
   */
  publish?: boolean;
  /** Browser origins allowed to call the API (CORS). Default: the Vite dev server and the desktop app (`DEFAULT_ALLOWED_ORIGINS`). */
  allowedOrigins?: readonly string[];
}

export interface Core {
  info: CoreInfo;
  /** `http://127.0.0.1:<port>` */
  url: string;
  /** The main thread's connection: reads, and short writes in `transaction()`. */
  db: Db;
  ingest: IngestService;
  fixes: FixService;
  settings: SettingsStore;
  close(): Promise<void>;
}

/**
 * Starts the core for a data dir (docs/ARCHITECTURE.md, Process model): takes the core lock,
 * migrates the database, starts the ingest worker (ingest, catalog, detection), serves the HTTP API
 * on 127.0.0.1 with a fresh bearer token, and writes `core.json`. The Electron utilityProcess and
 * the CLI's in-process core both start here; `close()` undoes all of it.
 */
export async function startCore(paths: CorePaths, options: CoreOptions = {}): Promise<Core> {
  mkdirSync(paths.dataDir, { recursive: true });
  const lock = acquireCoreLock(paths.dataDir);
  const cleanups: Array<() => unknown> = [() => lock.release()];
  const cleanup = async () => {
    for (const fn of cleanups.reverse()) await fn();
  };
  try {
    const db = openDatabase(join(paths.dataDir, DB_FILE_NAME));
    cleanups.push(() => db.close());
    const runDir = providerRunDir(paths.dataDir);
    mkdirSync(runDir, { recursive: true });
    const settings = new SettingsStore(db, options.providers ?? createProviders({ home: paths.home, runDir, ollamaUrl: OLLAMA_URL }));
    const token = randomBytes(32).toString("hex");
    const sweep = { running: false, progress: null as { done: number; total: number } | null, last: lastSweep(db), lastError: null as string | null };
    const saveSweep = db.prepare("INSERT INTO last_sweep (id, stats) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET stats = excluded.stats");
    let broadcast: (event: CoreEvent) => void = () => {};
    const emit = (event: CoreEvent) => {
      broadcast(event);
      options.onEvent?.(event);
    };

    const ingest = startIngest(paths, {
      ...options,
      onStart: () => {
        sweep.running = true;
        sweep.progress = null;
        emit({ type: "sweep_started" });
      },
      onProgress: (done, total) => {
        sweep.progress = { done, total };
        emit({ type: "sweep_progress", done, total });
      },
      onSweep: (stats) => {
        Object.assign(sweep, { running: false, progress: null, last: stats, lastError: null });
        saveSweep.run(JSON.stringify(stats));
        emit({ type: "sweep_done", stats });
      },
      onError: (message) => {
        Object.assign(sweep, { running: false, progress: null, lastError: message });
        emit({ type: "sweep_failed", message });
      },
    });
    cleanups.push(() => ingest.close());
    const background = () => void ingest.sweep().catch(() => {}); // reported through onError

    const fixes = new FixService({ db, dataDir: paths.dataDir, settings, emit, filesChanged: background });
    // Runs before the database closes: running generations are cancelled and record it.
    cleanups.push(() => fixes.close());
    fixes.failInterrupted();
    fixes.reconcile();
    const startedAt = new Date().toISOString();
    const windowDays = async () => (await settings.get()).followupWindowDays;

    const handlers: Handlers = {
      status: (): CoreStatus => ({ version: CORE_VERSION, pid: process.pid, startedAt, dataDir: paths.dataDir, sweep, counts: counts(db) }),
      scan: () => ingest.sweep(),
      scopes: () => listScopes(db),
      tripups: ({ query }) => listTripups(db, scopeParam(query.scope)),
      tripup: ({ params }) => getTripup(db, params.key!) ?? notFound(`no trip-up ${params.key}`),
      usage: ({ query }) => documentUsage(db, scopeParam(query.scope)),
      files: ({ query }) => {
        const scope = scopeParam(query.scope);
        if (scope?.kind !== "project") throw new CoreError("bad_request", "files needs a project scope: project:<id>");
        return fileUsage(db, scope.projectId, (query.kind as FileKind | undefined) ?? null, query.q ?? "");
      },
      fixPrompt: ({ params, query }) => fixes.fixPromptPreview(params.key!, query.escalateFrom ? Number(query.escalateFrom) : null, query.member ?? null),
      detectPrompt: ({ query }) => fixes.detectPromptPreview(query.scope ?? ""),
      detectStatus: () => fixes.detectStatus(),
      acknowledge: ({ body }) => {
        const { role, scope, provider, shape } = body as { role: "detect" | "fix"; scope: string; provider?: ProviderId | null; shape?: string };
        return fixes.acknowledge(role, scope, { provider: provider ?? null, ...(shape === undefined ? {} : { shape }) });
      },
      generateFix: ({ params, body }) => {
        const request = body as { escalateFrom?: number | null; member?: string | null };
        return fixes.generate(params.key!, request.escalateFrom ?? null, request.member ?? null);
      },
      fixes: ({ query }) => fixes.list(query.tripup ?? null),
      fix: ({ params }) => fixes.get(idParam(params.id)),
      applyFix: ({ params }) => fixes.apply(idParam(params.id)),
      revertFix: ({ params }) => fixes.revert(idParam(params.id)),
      followups: async ({ query }) => listFollowups(db, scopeParam(query.scope), await windowDays()),
      followup: async ({ params }) => getFollowup(db, idParam(params.id), await windowDays()) ?? notFound(`no follow-up for proposal ${params.id}`),
      providers: () => settings.providerStatuses(true),
      models: ({ params }) => settings.models(params.id!),
      settings: () => settings.get(),
      updateSettings: async ({ body }) => {
        const updated = await settings.set(body as Parameters<SettingsStore["set"]>[0]);
        emit({ type: "settings_updated" });
        return updated;
      },
    };
    const server = createApiServer(token, handlers, options.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS);
    broadcast = server.broadcast;
    const port = await server.listen();
    cleanups.push(() => server.close());
    const info: CoreInfo = { pid: process.pid, port, token, startedAt, version: CORE_VERSION, dataDir: paths.dataDir };
    if (options.publish !== false) {
      writeCoreInfo(paths.dataDir, info);
      cleanups.push(() => removeCoreInfo(paths.dataDir, info));
    }
    if (options.initialSweep !== false) background();

    let closed: Promise<void> | null = null;
    return {
      info,
      url: `http://127.0.0.1:${port}`,
      db,
      ingest,
      fixes,
      settings,
      close: () => (closed ??= cleanup()),
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** The last sweep's stats, kept across restarts; null when none was recorded (or by an older version). */
function lastSweep(db: Db): SweepStats | null {
  const row = db.prepare("SELECT stats FROM last_sweep WHERE id = 1").get() as { stats: string } | undefined;
  if (!row) return null;
  const parsed = SweepStats.safeParse(JSON.parse(row.stats));
  return parsed.success ? parsed.data : null;
}

function counts(db: Db): CoreStatus["counts"] {
  return db
    .prepare(
      `SELECT (SELECT count(*) FROM sessions) AS sessions,
         (SELECT count(*) FROM sessions WHERE project_status IN ('pending', 'unassigned')) AS sessionsPending,
         (SELECT count(*) FROM events) AS events,
         (SELECT count(*) FROM documents WHERE gone_at IS NULL) AS documents,
         (SELECT count(*) FROM findings) AS findings,
         (SELECT count(DISTINCT tripup_key) FROM findings) AS tripups`,
    )
    .get() as unknown as CoreStatus["counts"];
}

function scopeParam(value: string | undefined): Scope | null {
  if (value === undefined || value === "") return null;
  const scope = parseScopeKey(value);
  if (!scope) throw new CoreError("bad_request", `bad scope ${JSON.stringify(value)}: use global or project:<id>`);
  return scope;
}

function idParam(value: string | undefined): number {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new CoreError("bad_request", `bad id ${JSON.stringify(value)}`);
  return id;
}

function notFound(message: string): never {
  throw new CoreError("not_found", message);
}
