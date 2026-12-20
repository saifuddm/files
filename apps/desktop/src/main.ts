/**
 * Electron main process (docs/ARCHITECTURE.md, Process model): one instance, one window, the core
 * in a utilityProcess. The renderer gets the core's port and token only over IPC; it runs
 * sandboxed with context isolation, no Node, a strict CSP, and every outside link goes to the
 * default browser.
 */
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { app, BrowserWindow, ipcMain, nativeTheme, protocol, session, shell, utilityProcess, type UtilityProcess, type WebContents } from "electron";
import { APP_HOST, APP_ORIGIN, APP_SCHEME, IPC, type CoreProcessMessage, type CoreState, type MainToCoreMessage } from "./ipc.ts";
import { contentSecurityPolicy, isExternalUrl, originOf, resolveInside } from "./security.ts";

const DEV_URL = process.env.TRIPUP_DEV_URL; // set by `pnpm dev`: Vite's dev server
const DATA_DIR = process.env.TRIPUP_DATA_DIR || join(app.getPath("appData"), "Tripup");
const RENDERER_DIR = join(__dirname, "renderer");
const STOP_TIMEOUT_MS = 5000;
const CAPTURE_PATH = process.env.TRIPUP_CAPTURE;
const CAPTURE_DELAY_MS = Number(process.env.TRIPUP_CAPTURE_DELAY_MS ?? 8000);

app.setName("Tripup");
// Chromium's own storage lives inside the data dir, apart from the core's files.
app.setPath("userData", join(DATA_DIR, "electron"));

protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

let window: BrowserWindow | null = null;
let core: UtilityProcess | null = null;
let coreState: CoreState = { state: "starting" };
let quitting = false;

function log(message: string) {
  console.log(`[tripup] ${message}`);
}

function setCoreState(state: CoreState) {
  coreState = state;
  log(state.state === "ready" ? `core ready on ${state.baseUrl}` : state.state === "failed" ? `core failed: ${state.message}` : "core starting");
  window?.webContents.send(IPC.coreStateChanged, state);
}

function startCoreProcess() {
  setCoreState({ state: "starting" });
  const child = utilityProcess.fork(join(__dirname, "core.mjs"), [], {
    serviceName: "Tripup Core",
    env: { ...process.env, TRIPUP_DATA_DIR: DATA_DIR },
    stdio: "inherit",
  });
  core = child;
  child.on("message", (message: CoreProcessMessage) => {
    if (message.type === "ready") {
      if (message.attached) log("attached to a core that was already running");
      setCoreState({ state: "ready", baseUrl: message.baseUrl, token: message.token });
    } else if (message.type === "starting") setCoreState({ state: "starting" });
    else setCoreState({ state: "failed", message: message.message });
  });
  child.on("exit", (code) => {
    if (core === child) core = null;
    if (quitting) return;
    if (coreState.state !== "failed") setCoreState({ state: "failed", message: `The Tripup core stopped unexpectedly (exit code ${code}).` });
  });
}

function stopCoreProcess(): Promise<void> {
  const child = core;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve();
    }, STOP_TIMEOUT_MS);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.postMessage({ type: "stop" } satisfies MainToCoreMessage);
  });
}

const appOrigin = () => (DEV_URL ? originOf(DEV_URL) : APP_ORIGIN);

/** Only the app's own page may ask for the core's token. */
function fromApp(sender: WebContents, frameUrl: string | undefined): boolean {
  if (!window || sender !== window.webContents || !frameUrl) return false;
  return originOf(frameUrl) === appOrigin();
}

function serveRenderer() {
  const csp = contentSecurityPolicy(false);
  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url);
    const path = url.host === APP_HOST ? resolveInside(RENDERER_DIR, url.pathname === "/" ? "/index.html" : url.pathname) : null;
    if (!path) return new Response("Not found", { status: 404 });
    try {
      const body = await readFile(path);
      return new Response(body, { headers: { "content-type": contentType(path), "content-security-policy": csp, "x-content-type-options": "nosniff" } });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}

function contentType(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1);
  return (
    { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", svg: "image/svg+xml", png: "image/png", woff2: "font/woff2", json: "application/json" }[
      ext
    ] ?? "application/octet-stream"
  );
}

/**
 * Smoke checks (TRIPUP_CAPTURE=<file.png>): once the core is ready and the UI has rendered for a
 * few seconds, save the window and log what it shows, then quit. Screen capture permission is
 * not needed.
 */
async function captureWhenReady(contents: WebContents, path: string) {
  for (let i = 0; i < 120 && coreState.state === "starting"; i++) await new Promise((resolve) => setTimeout(resolve, 500));
  await new Promise((resolve) => setTimeout(resolve, CAPTURE_DELAY_MS));
  const image = await contents.capturePage();
  await writeFile(path, image.toPNG());
  const text = String(await contents.executeJavaScript("document.body.innerText")).replace(/\s+/g, " ").slice(0, 300);
  log(`captured window to ${path}: ${text}`);
  app.quit();
}

function createWindow() {
  window = new BrowserWindow({
    width: 1240,
    height: 800,
    minWidth: 900,
    minHeight: 560,
    title: "Tripup",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 14, y: 13 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1e1e1e" : "#ffffff",
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (originOf(url) === appOrigin()) return;
    event.preventDefault();
    if (isExternalUrl(url)) void shell.openExternal(url);
  });
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("did-finish-load", () => {
    log(`window loaded ${contents.getURL().split("#")[0]}`);
    if (CAPTURE_PATH) void captureWhenReady(contents, CAPTURE_PATH);
  });
  contents.on("console-message", (event) => {
    if (event.level === "error") log(`renderer error: ${event.message}`);
  });
  window.once("ready-to-show", () => window?.show());
  window.on("closed", () => {
    window = null;
  });
  void window.loadURL(DEV_URL ?? `${APP_ORIGIN}/index.html`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!window) return createWindow();
    if (window.isMinimized()) window.restore();
    window.focus();
  });

  ipcMain.handle(IPC.coreState, (event) => (fromApp(event.sender, event.senderFrame?.url) ? coreState : { state: "failed", message: "not allowed" }));
  ipcMain.handle(IPC.restartCore, async (event) => {
    if (!fromApp(event.sender, event.senderFrame?.url)) return;
    await stopCoreProcess();
    startCoreProcess();
  });

  app.whenReady().then(() => {
    if (DEV_URL) {
      const csp = contentSecurityPolicy(true);
      session.defaultSession.webRequest.onHeadersReceived({ urls: [`${new URL(DEV_URL).origin}/*`] }, (details, callback) =>
        callback({ responseHeaders: { ...details.responseHeaders, "content-security-policy": [csp] } }),
      );
    } else serveRenderer();
    // The renderer needs no permissions (camera, notifications, …).
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    startCoreProcess();
    createWindow();
    log(`data dir ${DATA_DIR}`);
  });

  app.on("activate", () => {
    if (!window) createWindow();
  });

  // Closing the window keeps the app (and the core watching logs) running, as Mac apps do.
  app.on("window-all-closed", () => {});

  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    void stopCoreProcess().then(() => app.quit());
  });
}
