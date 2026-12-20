/**
 * Sandboxed preload: exposes `window.tripup` (the web app's DesktopBridge) and nothing else. The
 * core's port and token come from the main process over IPC; no Node API reaches the page.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { DesktopBridge } from "../../web/src/bridge.ts";
import { IPC, type CoreState } from "./ipc.ts";

const bridge: DesktopBridge = {
  coreState: () => ipcRenderer.invoke(IPC.coreState) as Promise<CoreState>,
  onCoreState(listener) {
    const handler = (_event: IpcRendererEvent, state: CoreState) => listener(state);
    ipcRenderer.on(IPC.coreStateChanged, handler);
    return () => void ipcRenderer.off(IPC.coreStateChanged, handler);
  },
  restartCore: () => ipcRenderer.invoke(IPC.restartCore) as Promise<void>,
};

contextBridge.exposeInMainWorld("tripup", bridge);
