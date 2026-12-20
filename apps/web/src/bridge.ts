/**
 * What the desktop preload exposes to the renderer as `window.tripup`. The core runs in an Electron
 * utilityProcess; the renderer learns its port and token only through this bridge, over IPC.
 * In a plain browser (development, screenshots), the connection comes from the URL hash instead:
 * `#core=http://127.0.0.1:<port>&token=<token>`.
 */

export type CoreState =
  | { state: "starting" }
  | { state: "ready"; baseUrl: string; token: string }
  | { state: "failed"; message: string };

export interface DesktopBridge {
  /** The core's current state; resolves immediately. */
  coreState(): Promise<CoreState>;
  /** Called on every change (started, crashed, restarted). Returns an unsubscribe function. */
  onCoreState(listener: (state: CoreState) => void): () => void;
  /** Starts the core again after it failed. */
  restartCore(): Promise<void>;
}

declare global {
  interface Window {
    tripup?: DesktopBridge;
  }
}

/** The connection a browser page was given in its URL hash, if any. */
export function hashConnection(hash: string): CoreState | null {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const baseUrl = params.get("core");
  const token = params.get("token");
  if (!baseUrl || !token) return null;
  return { state: "ready", baseUrl, token };
}
