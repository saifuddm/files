import { useCallback, useEffect, useState } from "react";
import type { ApiClient } from "@tripup/contracts";
import { CommandBar } from "./CommandBar.tsx";
import { ALL_SCOPE } from "./format.ts";
import { LiveProvider } from "./live.tsx";
import { FilesScreen } from "./screens/Files.tsx";
import { FollowupsScreen } from "./screens/Followups.tsx";
import { SettingsScreen } from "./screens/Settings.tsx";
import { TripupsScreen } from "./screens/Tripups.tsx";
import { UsageScreen } from "./screens/Usage.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { Toolbar } from "./Toolbar.tsx";

export type Screen = "tripups" | "followups" | "files" | "usage" | "settings";

/** Where the user is: screen, scope, and the selection on each screen. */
export interface Nav {
  screen: Screen;
  scope: string;
  tripup: string | null;
  followup: number | null;
  document: number | null;
  /** Files: the selected file's project-relative path. */
  file: string | null;
  /** Files: the path search (⌘K can start one). */
  fileQuery: string;
  /** Set by "Try a stronger fix" on a failing follow-up: generate for this trip-up from that proposal. */
  escalate: { key: string; from: number } | null;
}

export type Navigate = (patch: Partial<Nav>) => void;

// v2: the default changed from global skills to All; an old stored default would hide projects.
const SCOPE_STORAGE_KEY = "tripup.scope.v2";

function initialNav(): Nav {
  let scope = ALL_SCOPE;
  try {
    scope = localStorage.getItem(SCOPE_STORAGE_KEY) ?? ALL_SCOPE;
  } catch {
    // Storage unavailable: start at All.
  }
  const screen = new URLSearchParams(location.search).get("screen");
  return {
    screen: screen === "followups" || screen === "files" || screen === "usage" || screen === "settings" ? screen : "tripups",
    scope,
    tripup: null,
    followup: null,
    document: null,
    file: null,
    fileQuery: "",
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
        if (patch.scope !== undefined && patch.scope !== current.scope) Object.assign(next, { tripup: null, followup: null, document: null, file: null, fileQuery: "", escalate: null, ...patch });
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

  const [commandsOpen, setCommandsOpen] = useState(false);

  return (
    <LiveProvider client={client}>
      <CommandBar open={commandsOpen} onOpenChange={setCommandsOpen} nav={nav} navigate={navigate} />
      <div className="grid h-full grid-rows-[auto_minmax(0,1fr)]">
        <Toolbar nav={nav} navigate={navigate} desktop={desktop} onOpenCommands={() => setCommandsOpen(true)} />
        <div className="grid min-h-0 grid-cols-[180px_minmax(0,1fr)]">
          <Sidebar nav={nav} navigate={navigate} />
          <main className="min-h-0 min-w-0">
            {nav.screen === "tripups" && <TripupsScreen nav={nav} navigate={navigate} />}
            {nav.screen === "followups" && <FollowupsScreen nav={nav} navigate={navigate} />}
            {nav.screen === "files" && <FilesScreen nav={nav} navigate={navigate} />}
            {nav.screen === "usage" && <UsageScreen nav={nav} navigate={navigate} />}
            {nav.screen === "settings" && <SettingsScreen />}
          </main>
        </div>
      </div>
    </LiveProvider>
  );
}
