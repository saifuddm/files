/** Constants and messages shared by the main process, the preload, and the core process (no Node imports: the preload is sandboxed). */
import type { CoreState } from "../../web/src/bridge.ts";

export type { CoreState };

/**
 * The renderer is served from this origin (a privileged custom scheme), so the core's Origin
 * allowlist names exactly one app origin. Vite's dev server is the other allowed origin.
 */
export const APP_SCHEME = "tripup";
export const APP_HOST = "app";
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const DEV_ORIGIN = "http://127.0.0.1:5733";

export const IPC = {
  coreState: "tripup:core-state",
  coreStateChanged: "tripup:core-state-changed",
  restartCore: "tripup:restart-core",
} as const;

/** Messages from the core utilityProcess to the main process. */
export type CoreProcessMessage =
  | { type: "ready"; baseUrl: string; token: string; attached: boolean }
  /** The attached core stopped: taking over or attaching to the next. */
  | { type: "starting" }
  | { type: "failed"; message: string };

/** Messages from the main process to the core utilityProcess. */
export type MainToCoreMessage = { type: "stop" };

