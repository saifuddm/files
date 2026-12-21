import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { keepPreviousData, QueryClient, QueryClientProvider, skipToken, useQuery, type QueryKey, type UseQueryOptions } from "@tanstack/react-query";
import type { ApiClient, CoreEvent } from "@tripup/contracts";

/**
 * The UI's connection to the core: the typed client, a TanStack Query cache, and the sweep state.
 * Whenever the core reports a change on `/v1/events` (sweep done, fix updated, settings updated),
 * every live query is invalidated and refetches quietly, so screens stay live without polling.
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
  sweep: SweepState;
  /** Refetches every live query (after a mutation this UI made). */
  refresh(): void;
}

const LiveContext = createContext<Live | null>(null);

const RECONNECT_MS = [500, 1000, 2000, 5000];

export function LiveProvider({ client, children }: { client: ApiClient; children: ReactNode }) {
  // Freshness comes from core events, so data never goes stale on a timer or window focus. A failed
  // load shows its error and a retry at once: the core is local, so retrying silently only delays it.
  const queries = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false } } }),
    [client],
  );
  const [sweep, setSweep] = useState<SweepState>({ running: false, done: 0, total: 0, lastDoneAt: null, error: null });
  const refresh = useCallback(() => void queries.invalidateQueries({ predicate: (query) => query.meta?.live !== false }), [queries]);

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

  return (
    <QueryClientProvider client={queries}>
      <LiveContext.Provider value={{ client, sweep, refresh }}>{children}</LiveContext.Provider>
    </QueryClientProvider>
  );
}

export function useLive(): Live {
  const live = useContext(LiveContext);
  if (!live) throw new Error("useLive outside LiveProvider");
  return live;
}

/**
 * Loads `load(client)` with TanStack Query under `key`. A new key starts empty (a different thing is
 * loading); a refresh keeps showing the old data until the new data arrives. `key: null` loads nothing.
 * `live: false` keeps a query out of refreshes: provider status runs the CLIs, so it loads once.
 * `keepPrevious`: a new key keeps showing the last key's data until its own arrives (a search being typed).
 */
export function useResource<T>(
  key: QueryKey | null,
  load: (client: ApiClient) => Promise<T>,
  options: { live?: boolean; keepPrevious?: boolean; refetchInterval?: UseQueryOptions<T>["refetchInterval"] } = {},
) {
  const { client } = useLive();
  return useQuery({
    queryKey: key ?? ["none"],
    queryFn: key === null ? skipToken : () => load(client),
    meta: { live: options.live !== false },
    placeholderData: options.keepPrevious ? keepPreviousData : undefined,
    refetchInterval: options.refetchInterval,
  });
}
