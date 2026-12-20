/**
 * Entry of the core utilityProcess: keeps a working core for the app's data dir and reports its
 * port and token to the main process (docs/ARCHITECTURE.md, Process model). It starts the core
 * (lock, database, ingest worker, HTTP API), or attaches to a published core another process owns
 * (`tripup serve`) and takes over when that one stops. While a CLI command's in-process core holds
 * the lock, it waits for the command to finish.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { holdCore, type CoreHolder } from "@tripup/core";
import type { CoreProcessMessage, MainToCoreMessage } from "./ipc.ts";

const port = process.parentPort;
const send = (message: CoreProcessMessage) => port.postMessage(message);
const dataDir = process.env.TRIPUP_DATA_DIR;
// The bundle emits the ingest worker next to this file (scripts/build.ts).
const workerUrl = pathToFileURL(join(import.meta.dirname, "core-worker.mjs"));
let holder: CoreHolder | null = null;
let stopping = false;

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  try {
    await holder?.close();
  } finally {
    process.exit(code);
  }
}

port.on("message", (event: { data: MainToCoreMessage }) => {
  if (event.data.type === "stop") void stop();
});

if (!dataDir) {
  send({ type: "failed", message: "TRIPUP_DATA_DIR is not set" });
  setTimeout(() => process.exit(1), 100);
} else {
  holder = holdCore(
    { home: homedir(), dataDir },
    { workerUrl },
    {
      onReady: ({ baseUrl, token, attached }) => send({ type: "ready", baseUrl, token, attached }),
      onConnecting: () => send({ type: "starting" }),
      onFailed: (message) => {
        send({ type: "failed", message });
        setTimeout(() => void stop(1), 100);
      },
    },
  );
}
