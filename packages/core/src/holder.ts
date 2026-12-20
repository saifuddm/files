import type { ApiClient, CoreInfo } from "@tripup/contracts";
import { connectToCore, isAlive } from "./client.ts";
import { readCoreInfo } from "./core-info.ts";
import { startCore, type Core, type CoreOptions } from "./core.ts";
import { CoreLockedError } from "./lock.ts";
import type { CorePaths } from "./paths.ts";

/**
 * Getting a core for a data dir when another process may own it (docs/ARCHITECTURE.md, Process
 * model). The lock owner is either a published core (the app, `tripup serve`: it wrote core.json
 * and runs until stopped), which callers attach to, or a command-scoped core (a CLI command's
 * in-process core: it publishes nothing and closes when its command ends), which callers wait out.
 */

export type Acquired = { kind: "own"; core: Core } | { kind: "attached"; info: CoreInfo; client: ApiClient };

export interface AcquireOptions {
  /** Give up after this long while the lock is held by a core that publishes nothing. Default: never. */
  waitMs?: number;
  /** How often to look again. Default 250 ms. */
  pollMs?: number;
  signal?: AbortSignal;
}

/** Starts a core, or attaches to the published core holding the lock, waiting while a command-scoped core holds it. */
export async function acquireCore(paths: CorePaths, options: CoreOptions, acquire: AcquireOptions = {}): Promise<Acquired> {
  const pollMs = acquire.pollMs ?? 250;
  const deadline = Date.now() + (acquire.waitMs ?? Infinity);
  for (;;) {
    acquire.signal?.throwIfAborted();
    const running = await answering(paths.dataDir);
    if (running) return { kind: "attached", ...running };
    try {
      return { kind: "own", core: await startCore(paths, options) };
    } catch (error) {
      if (!(error instanceof CoreLockedError)) throw error;
      // The owner may be publishing right now, or be a command-scoped core: look again shortly.
      if (Date.now() >= deadline) throw error;
    }
    await sleep(pollMs, acquire.signal);
  }
}

/** The published core, if it answers. */
async function answering(dataDir: string): Promise<{ info: CoreInfo; client: ApiClient } | null> {
  const running = connectToCore(dataDir);
  if (!running) return null;
  try {
    await running.client.status();
    return running;
  } catch {
    return null;
  }
}

/** Resolves once the attached core has stopped: its process is gone, or core.json no longer names it. */
export async function ownerGone(dataDir: string, info: CoreInfo, options: { pollMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  while (isAlive(info.pid) && readCoreInfo(dataDir)?.token === info.token) await sleep(options.pollMs ?? 1000, options.signal);
}

export interface Connection {
  baseUrl: string;
  token: string;
  /** True when another process (`tripup serve`) owns the core. */
  attached: boolean;
}

export interface CoreHolder {
  /** Stops watching; closes the core if this process owns one. */
  close(): Promise<void>;
}

/**
 * Keeps a working core for a long-lived process (the app): owns one, or attaches to a published
 * one and takes over (or attaches to the next) when that one stops. `onConnecting` reports that
 * the previous connection is no longer usable; `onReady` each new one; `onFailed` an error that
 * retrying would not fix (the holder stops).
 */
export function holdCore(
  paths: CorePaths,
  options: CoreOptions,
  events: { onReady(connection: Connection): void; onConnecting?(): void; onFailed(message: string): void },
  timing: { pollMs?: number } = {},
): CoreHolder {
  const abort = new AbortController();
  let own: Core | null = null;
  const loop = (async () => {
    for (;;) {
      const acquired = await acquireCore(paths, options, { signal: abort.signal, ...(timing.pollMs ? { pollMs: timing.pollMs } : {}) });
      if (acquired.kind === "own") {
        own = acquired.core;
        events.onReady({ baseUrl: own.url, token: own.info.token, attached: false });
        return;
      }
      events.onReady({ baseUrl: `http://127.0.0.1:${acquired.info.port}`, token: acquired.info.token, attached: true });
      await ownerGone(paths.dataDir, acquired.info, { signal: abort.signal, ...(timing.pollMs ? { pollMs: timing.pollMs } : {}) });
      events.onConnecting?.();
    }
  })().catch((error: unknown) => {
    if (abort.signal.aborted) return;
    events.onFailed(error instanceof Error ? error.message : String(error));
  });
  return {
    async close() {
      abort.abort();
      await loop;
      await (own as Core | null)?.close();
    },
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
