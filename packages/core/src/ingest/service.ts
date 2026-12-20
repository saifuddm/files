import { watch, type FSWatcher } from "node:fs";
import { Worker } from "node:worker_threads";
import type { SweepStats } from "@tripup/contracts";
import type { CorePaths } from "../paths.ts";
import type { SweepOutcome, WatchPath } from "./sweep.ts";

/**
 * Main-thread side of ingest: owns the worker thread, the watcher, and the periodic sweep. The watcher
 * and timer only decide when to sweep; the worker decides what to read. Requests during a running
 * sweep coalesce into one follow-up sweep.
 */

/** `cancel` is handled at once (not queued behind a sweep): it aborts the running sweep. */
export type WorkerRequest = { type: "sweep"; id: number } | { type: "cancel" } | { type: "close" };
export type WorkerReply =
  | ({ type: "done"; id: number } & SweepOutcome)
  | { type: "failed"; id: number; message: string }
  | { type: "progress"; id: number; done: number; total: number };

export interface WorkerData {
  paths: CorePaths;
  classify: boolean;
}

export interface IngestOptions {
  /** Classify user corrections with the `detect` provider (repeated_correction). Default true. */
  classify?: boolean;
  /** Follow source and document dirs with fs.watch. Default true. */
  watch?: boolean;
  /** Periodic sweep interval; 0 disables it. Default 5 minutes. */
  intervalMs?: number;
  debounceMs?: number;
  /**
   * The ingest worker's entry file. Default: `./worker.ts` next to this module, which is right when
   * Node runs the sources. A bundle (the CLI, Electron) emits the worker as its own file and passes it.
   */
  workerUrl?: URL;
  onStart?: () => void;
  onProgress?: (done: number, total: number) => void;
  onSweep?: (stats: SweepStats) => void;
  onError?: (message: string) => void;
}

export interface IngestService {
  /** Runs a sweep (or joins the next one if a sweep is running) and resolves with its stats. */
  sweep(): Promise<SweepStats>;
  close(): Promise<void>;
}

/** After cancel, how long a sweep gets to stop before the worker is terminated. */
const CLOSE_GRACE_MS = 10_000;

interface Pending {
  id: number;
  promise: Promise<SweepStats>;
  resolve: (stats: SweepStats) => void;
  reject: (error: Error) => void;
}

export function startIngest(paths: CorePaths, options: IngestOptions = {}): IngestService {
  const worker = new Worker(options.workerUrl ?? new URL("./worker.ts", import.meta.url), { workerData: { paths, classify: options.classify ?? true } satisfies WorkerData });
  const watchers = new Map<string, FSWatcher>();
  let nextId = 1;
  let running: Pending | null = null;
  let queued: Pending | null = null;
  let debounce: NodeJS.Timeout | undefined;
  let closed = false;
  /** Set when the worker died (startup failure, crash): every pending and future sweep fails with it. */
  let dead: Error | null = null;
  const exited = new Promise<void>((resolve) =>
    worker.once("exit", (code) => {
      dead ??= new Error(`ingest worker exited (code ${code})`);
      running?.reject(dead);
      queued?.reject(dead);
      running = queued = null;
      resolve();
    }),
  );

  const pending = (): Pending => {
    let resolve!: (stats: SweepStats) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<SweepStats>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { id: nextId++, promise, resolve, reject };
  };

  const start = (job: Pending) => {
    running = job;
    options.onStart?.();
    worker.postMessage({ type: "sweep", id: job.id } satisfies WorkerRequest);
  };

  const finish = () => {
    running = null;
    if (queued && !closed) {
      const next = queued;
      queued = null;
      start(next);
    }
  };

  worker.on("message", (message: WorkerReply) => {
    if (message.type === "progress") {
      options.onProgress?.(message.done, message.total);
      return;
    }
    const job = running;
    if (!job || job.id !== message.id) return;
    if (message.type === "done") {
      if (options.watch !== false && !closed) syncWatchers(message.watchPaths);
      options.onSweep?.(message.stats);
      job.resolve(message.stats);
    } else {
      options.onError?.(message.message);
      job.reject(new Error(message.message));
    }
    finish();
  });
  worker.on("error", (error) => {
    options.onError?.(error.message);
    dead = error;
  });

  const sweep = (): Promise<SweepStats> => {
    if (closed) return Promise.reject(new Error("ingest service is closed"));
    if (dead) return Promise.reject(dead);
    if (!running) {
      const job = pending();
      start(job);
      return job.promise;
    }
    queued ??= pending();
    return queued.promise;
  };

  const background = () => {
    sweep().catch(() => {}); // reported through onError
  };

  const syncWatchers = (paths: WatchPath[]) => {
    const wanted = new Map(paths.map((watchPath) => [`${watchPath.recursive}:${watchPath.path}`, watchPath]));
    for (const [key, watcher] of watchers) {
      if (!wanted.has(key)) {
        watcher.close();
        watchers.delete(key);
      }
    }
    for (const [key, watchPath] of wanted) {
      if (watchers.has(key)) continue;
      try {
        const watcher = watch(watchPath.path, { recursive: watchPath.recursive, persistent: false }, () => {
          clearTimeout(debounce);
          debounce = setTimeout(background, options.debounceMs ?? 2000);
        });
        watcher.on("error", () => {
          watcher.close();
          watchers.delete(key); // re-added after the next sweep if the path still exists
        });
        watchers.set(key, watcher);
      } catch {
        // Not watchable right now (removed, permissions); the periodic sweep still covers it.
      }
    }
  };

  const intervalMs = options.intervalMs ?? 5 * 60 * 1000;
  const timer = intervalMs > 0 ? setInterval(background, intervalMs) : undefined;
  timer?.unref();

  return {
    sweep,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      clearTimeout(debounce);
      for (const watcher of watchers.values()) watcher.close();
      queued?.reject(new Error("ingest service is closed"));
      queued = null;
      // Cancel the running sweep (its provider calls are killed) instead of waiting for it.
      if (!dead) worker.postMessage({ type: "cancel" } satisfies WorkerRequest);
      const stuck = setTimeout(() => void worker.terminate(), CLOSE_GRACE_MS);
      await running?.promise.catch(() => {});
      if (!dead) worker.postMessage({ type: "close" } satisfies WorkerRequest);
      await exited;
      clearTimeout(stuck);
    },
  };
}
