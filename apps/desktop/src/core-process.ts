/**
 * Entry of the core utilityProcess: starts the headless core (lock, database, ingest worker, HTTP
 * API) for the app's data dir and reports its port and token to the main process. If another core
 * already owns the data dir (the CLI's in-process core), the app attaches to that one instead.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { connectToCore, startCore, type Core } from "@tripup/core";
import type { CoreProcessMessage, MainToCoreMessage } from "./ipc.ts";

const port = process.parentPort;
const send = (message: CoreProcessMessage) => port.postMessage(message);
const dataDir = process.env.TRIPUP_DATA_DIR;
// The bundle emits the ingest worker next to this file (scripts/build.ts).
const workerUrl = pathToFileURL(join(import.meta.dirname, "core-worker.mjs"));
let core: Core | null = null;
let stopping = false;

async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    await core?.close();
  } finally {
    process.exit(0);
  }
}

port.on("message", (event: { data: MainToCoreMessage }) => {
  if (event.data.type === "stop") void stop();
});

async function main() {
  if (!dataDir) throw new Error("TRIPUP_DATA_DIR is not set");
  try {
    core = await startCore({ home: homedir(), dataDir }, { workerUrl });
    send({ type: "ready", baseUrl: core.url, token: core.info.token, attached: false });
    return;
  } catch (error) {
    // Another core holds the lock: use it if it answers.
    const running = connectToCore(dataDir);
    if (running) {
      try {
        await running.client.status();
        send({ type: "ready", baseUrl: `http://127.0.0.1:${running.info.port}`, token: running.info.token, attached: true });
        return;
      } catch {
        // Fall through to the original error.
      }
    }
    throw error;
  }
}

main().catch((error: unknown) => {
  send({ type: "failed", message: error instanceof Error ? error.message : String(error) });
  setTimeout(() => process.exit(1), 100);
});
