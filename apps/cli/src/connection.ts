import { createApiClient, type ApiClient } from "@tripup/contracts";
import { acquireCore, connectToCore, CoreLockedError, type CoreOptions } from "@tripup/core";
import { CliError, type Context } from "./context.ts";

/**
 * How a command reaches the core (docs/ARCHITECTURE.md, Process model). A running core (the app,
 * `tripup serve`) is found through core.json. Without one, the command starts a core in this process
 * for its own duration: it takes the core lock, never sweeps on its own, never watches, never
 * publishes core.json (nothing else may rely on a core that closes when the command ends), and
 * closes when the command ends. While another command's core holds the lock, the command waits for
 * it (up to LOCK_WAIT_MS). Callers say which happened, since data may be as old as the last scan.
 */

/** How long a command waits for another command's in-process core to finish. */
export const LOCK_WAIT_MS = 30_000;

export type Via = "running" | "in_process";

export interface Connection {
  client: ApiClient;
  via: Via;
}

export type Need =
  /** Use a running core, or start one in this process. */
  | "any"
  /** Only a running core will do (work that outlives the command): exit 3 without one. */
  | "running";

/** In-process cores in this process start and stop one at a time (`tripup mcp` serves calls concurrently). */
let inProcessQueue: Promise<unknown> = Promise.resolve();

declare const __TRIPUP_BUNDLE__: boolean | undefined;

/**
 * The ingest worker's file when running from the esbuild bundle, which emits it next to itself as
 * `ingest-worker.mjs`; undefined when Node runs the sources (the core's default is right then).
 */
export function bundledWorkerUrl(): URL | undefined {
  return typeof __TRIPUP_BUNDLE__ !== "undefined" && __TRIPUP_BUNDLE__ ? new URL("./ingest-worker.mjs", import.meta.url) : undefined;
}

export function coreOptionsFor(ctx: Context, overrides: Partial<CoreOptions> = {}): CoreOptions {
  const workerUrl = bundledWorkerUrl();
  return { ...(workerUrl ? { workerUrl } : {}), ...ctx.coreOptions, ...overrides };
}

export async function withCore<T>(ctx: Context, need: Need, fn: (connection: Connection) => Promise<T>): Promise<T> {
  const running = await findRunning(ctx);
  if (running) return fn({ client: running, via: "running" });
  if (need === "running") {
    throw new CliError("core_unavailable", `no Tripup core is running for ${ctx.dataDir}; start one with \`tripup serve\` or open the app`);
  }
  const turn = inProcessQueue.then(() => runInProcess(ctx, fn));
  inProcessQueue = turn.catch(() => {});
  return turn;
}

async function runInProcess<T>(ctx: Context, fn: (connection: Connection) => Promise<T>): Promise<T> {
  let acquired;
  try {
    acquired = await acquireCore(
      { home: ctx.home, dataDir: ctx.dataDir },
      coreOptionsFor(ctx, { initialSweep: false, watch: false, intervalMs: 0, publish: false }),
      { waitMs: ctx.lockWaitMs ?? LOCK_WAIT_MS },
    );
  } catch (error) {
    if (error instanceof CoreLockedError) {
      throw new CliError("conflict", `${error.message}: another tripup command is using ${ctx.dataDir}; try again when it finishes`);
    }
    throw error;
  }
  // A core started (and published) meanwhile: use it.
  if (acquired.kind === "attached") return fn({ client: acquired.client, via: "running" });
  const { core } = acquired;
  try {
    return await fn({ client: createApiClient({ baseUrl: core.url, token: core.info.token }), via: "in_process" });
  } finally {
    await core.close();
  }
}

/** The running (published) core's client. */
async function findRunning(ctx: Context): Promise<ApiClient | null> {
  return connectToCore(ctx.dataDir)?.client ?? null;
}

/** One line for human output when the command did not use a running core. */
export function viaNote(via: Via, what = "read from"): string | null {
  return via === "in_process" ? `No Tripup core is running: ${what} a core started in this process for this command (no background scan).` : null;
}
