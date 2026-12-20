import { useCallback, useEffect, useState } from "react";
import type { ApiClient } from "@tripup/contracts";
import { LiveProvider } from "./live.tsx";
import { FollowupsScreen } from "./screens/Followups.tsx";
import { SettingsScreen } from "./screens/Settings.tsx";
import { TripupsScreen } from "./screens/Tripups.tsx";
import { UsageScreen } from "./screens/Usage.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { Toolbar } from "./Toolbar.tsx";

export type Screen = "tripups" | "followups" | "usage" | "settings";

/** Where the user is: screen, scope, and the selection on each screen. */
export interface Nav {
  screen: Screen;
  scope: string;
  tripup: string | null;
  followup: number | null;
  document: number | null;
  /** Set by "Try a stronger fix" on a failing follow-up: generate for this trip-up from that proposal. */
  escalate: { key: string; from: number } | null;
}

export type Navigate = (patch: Partial<Nav>) => void;

const SCOPE_STORAGE_KEY = "tripup.scope";

function initialNav(): Nav {
  let scope = "global";
  try {
    scope = localStorage.getItem(SCOPE_STORAGE_KEY) ?? "global";
  } catch {
    // Storage unavailable: start at the global scope.
  }
  const screen = new URLSearchParams(location.search).get("screen");
  return {
    screen: screen === "followups" || screen === "usage" || screen === "settings" ? screen : "tripups",
    scope,
    tripup: null,
    followup: null,
    document: null,
    escalate: null,
  };
}

export function App({ client, desktop = false }: { client: ApiClient; desktop?: boolean }) {
  const [nav, setNav] = useState<Nav>(initialNav);
  const navigate: Navigate = useCallback(
    (patch) =>
      setNav((current) => {
        const next = { ...current, ...patch };
        // A new scope starts each screen at its first item.
        if (patch.scope !== undefined && patch.scope !== current.scope) Object.assign(next, { tripup: null, followup: null, document: null, escalate: null, ...patch });
        return next;
      }),
    [],
  );

  useEffect(() => {
    try {
      localStorage.setItem(SCOPE_STORAGE_KEY, nav.scope);
    } catch {
      // Not remembered; harmless.
    }
  }, [nav.scope]);

  return (
    <LiveProvider client={client}>
      <div className="grid h-full grid-rows-[auto_minmax(0,1fr)]">
        <Toolbar nav={nav} navigate={navigate} desktop={desktop} />
        <div className="grid min-h-0 grid-cols-[180px_minmax(0,1fr)]">
          <Sidebar nav={nav} navigate={navigate} />
          <main className="min-h-0 min-w-0">
            {nav.screen === "tripups" && <TripupsScreen nav={nav} navigate={navigate} />}
            {nav.screen === "followups" && <FollowupsScreen nav={nav} navigate={navigate} />}
            {nav.screen === "usage" && <UsageScreen nav={nav} navigate={navigate} />}
            {nav.screen === "settings" && <SettingsScreen />}
          </main>
        </div>
      </div>
    </LiveProvider>
  );
}
