import { useEffect, useMemo, useState } from "react";
import { createApiClient } from "@tripup/contracts";
import { App } from "./App.tsx";
import { hashConnection, type CoreState, type DesktopBridge } from "./bridge.ts";
import { Mascot } from "./Mascot.tsx";

/**
 * Finds the core and shows its state: starting, failed, or the app. In the desktop app the
 * connection comes from the preload bridge; in a browser, from the URL hash.
 */
export function Root({ bridge = window.tripup, hash = location.hash }: { bridge?: DesktopBridge | undefined; hash?: string }) {
  const [state, setState] = useState<CoreState>(() =>
    bridge ? { state: "starting" } : (hashConnection(hash) ?? { state: "failed", message: "Open Tripup from the Mac app. In a browser, pass #core=http://127.0.0.1:<port>&token=<token>." }),
  );

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const unsubscribe = bridge.onCoreState((next) => live && setState(next));
    bridge.coreState().then((next) => live && setState(next));
    return () => {
      live = false;
      unsubscribe();
    };
  }, [bridge]);

  const baseUrl = state.state === "ready" ? state.baseUrl : null;
  const token = state.state === "ready" ? state.token : null;
  const client = useMemo(() => (baseUrl && token ? createApiClient({ baseUrl, token }) : null), [baseUrl, token]);

  if (client) return <App client={client} desktop={bridge !== undefined} />;
  return <CoreGate state={state} desktop={bridge !== undefined} onRestart={bridge ? () => void bridge.restartCore() : undefined} />;
}

export function CoreGate({ state, desktop, onRestart }: { state: CoreState; desktop: boolean; onRestart: (() => void) | undefined }) {
  return (
    <div className="grid h-full grid-rows-[38px_minmax(0,1fr)]">
      <div className={`drag hair-b bg-card ${desktop ? "pl-[78px]" : ""}`} />
      <div className="grid place-items-center p-8">
        {state.state === "failed" ? (
          <div className="grid max-w-[46ch] justify-items-center gap-3 text-center" role="alert">
            <Mascot state="tripped" size={120} />
            <div className="text-[13px] font-medium">Tripup couldn't start</div>
            <p className="selectable m-0 text-xs text-pretty text-muted-fg">{state.message}</p>
            {onRestart && (
              <button className="btn" onClick={onRestart}>
                Try again
              </button>
            )}
          </div>
        ) : (
          <div className="grid justify-items-center gap-2.5 text-center" role="status">
            <Mascot state="reading" size={120} />
            <div className="text-[13px] font-medium">Starting Tripup…</div>
            <p className="m-0 max-w-[44ch] text-xs text-pretty text-muted-fg">Opening the database and starting to read your agent sessions. Nothing leaves this Mac.</p>
          </div>
        )}
      </div>
    </div>
  );
}
