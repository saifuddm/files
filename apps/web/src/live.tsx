import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { ApiClient, CoreEvent } from "@tripup/contracts";

/**
 * The UI's connection to the core: the typed client, and a revision that changes whenever the
 * core reports a change on `/v1/events` (sweep done, fix updated, settings updated). Every
 * resource refetches quietly when the revision changes, so screens stay live without polling.
 */

export interface SweepState {
  running: boolean;
  done: number;
  total: number;
  lastDoneAt: string | null;
  error: string | null;
}

interface Live {
  client: ApiClient;
  revision: number;
  sweep: SweepState;
  /** Bumps the revision (after a mutation this UI made). */
  refresh(): void;
}

const LiveContext = createContext<Live | null>(null);

const RECONNECT_MS = [500, 1000, 2000, 5000];

export function LiveProvider({ client, children }: { client: ApiClient; children: ReactNode }) {
  const [revision, setRevision] = useState(0);
  const [sweep, setSweep] = useState<SweepState>({ running: false, done: 0, total: 0, lastDoneAt: null, error: null });
  const refresh = useCallback(() => setRevision((r) => r + 1), []);

  useEffect(() => {
    const abort = new AbortController();
    let attempt = 0;
    let opens = 0;
    /** Counts events, so a status response older than an event that arrived meanwhile is dropped. */
    let seq = 0;
    const onEvent = (event: CoreEvent) => {
      attempt = 0;
      seq++;
      switch (event.type) {
        case "sweep_started":
          setSweep((s) => ({ ...s, running: true, done: 0, total: 0 }));
          break;
        case "sweep_progress":
          setSweep((s) => ({ ...s, running: true, done: event.done, total: event.total }));
          break;
        case "sweep_done":
          setSweep({ running: false, done: 0, total: 0, lastDoneAt: new Date().toISOString(), error: null });
          refresh();
          break;
        case "sweep_failed":
          setSweep((s) => ({ ...s, running: false, error: event.message }));
          break;
        case "fix_updated":
        case "settings_updated":
          refresh();
          break;
      }
    };
    /**
     * The core replays nothing, so every time the stream (re)opens: read the sweep state again, and
     * after a reconnect reload every resource, since events may have been missed while it was down.
     */
    const onOpen = () => {
      if (opens++ > 0) refresh();
      const sent = seq;
      client
        .status()
        .then((status) => {
          if (abort.signal.aborted || seq !== sent) return; // stale: an event since is newer
          setSweep({
            running: status.sweep.running,
            done: status.sweep.progress?.done ?? 0,
            total: status.sweep.progress?.total ?? 0,
            lastDoneAt: status.sweep.last ? new Date(Date.parse(status.sweep.last.startedAt) + status.sweep.last.elapsedMs).toISOString() : null,
            error: status.sweep.lastError,
          });
        })
        .catch(() => {});
    };
    (async () => {
      while (!abort.signal.aborted) {
        try {
          await client.events(onEvent, abort.signal, onOpen);
        } catch {
          // The stream dropped (core restarting, sleep): reconnect with backoff; onOpen catches up.
        }
        if (abort.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS[Math.min(attempt++, RECONNECT_MS.length - 1)]));
      }
    })();
    return () => abort.abort();
  }, [client, refresh]);

  return <LiveContext.Provider value={{ client, revision, sweep, refresh }}>{children}</LiveContext.Provider>;
}

export function useLive(): Live {
  const live = useContext(LiveContext);
  if (!live) throw new Error("useLive outside LiveProvider");
  return live;
}

export interface Resource<T> {
  data: T | undefined;
  error: Error | null;
  loading: boolean;
  reload(): void;
}

/**
 * Loads `load(client)` and reloads it when `key` or the live revision changes. A new key clears
 * the data (a different thing is loading); a revision change keeps showing the old data until the
 * new data arrives. `key: null` loads nothing.
 */
export function useResource<T>(key: string | null, load: (client: ApiClient) => Promise<T>, options: { live?: boolean } = {}): Resource<T> {
  const live = useLive();
  const client = live.client;
  // Resources that are expensive to compute (provider status runs the CLIs) skip live reloads.
  const revision = options.live === false ? 0 : live.revision;
  const [state, setState] = useState<{ key: string | null; data: T | undefined; error: Error | null; loading: boolean }>({
    key,
    data: undefined,
    error: null,
    loading: key !== null,
  });
  const [nonce, setNonce] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (key === null) {
      setState({ key, data: undefined, error: null, loading: false });
      return;
    }
    let current = true;
    setState((s) => (s.key === key ? { ...s, loading: true } : { key, data: undefined, error: null, loading: true }));
    loadRef.current(client).then(
      (data) => current && setState({ key, data, error: null, loading: false }),
      (error: unknown) =>
        current && setState((s) => ({ key, data: s.key === key ? s.data : undefined, error: error instanceof Error ? error : new Error(String(error)), loading: false })),
    );
    return () => {
      current = false;
    };
  }, [client, key, revision, nonce]);

  const stale = state.key !== key;
  return {
    data: stale ? undefined : state.data,
    error: stale ? null : state.error,
    loading: stale ? key !== null : state.loading,
    reload: useCallback(() => setNonce((n) => n + 1), []),
  };
}
