import { parentPort, workerData } from "node:worker_threads";
import { Sweeper } from "./sweep.ts";
import type { WorkerData, WorkerReply, WorkerRequest } from "./service.ts";

/** Entry point of the ingest worker thread: runs sweeps one at a time on its own SQLite connection. */

const port = parentPort!;
const data = workerData as WorkerData;
const sweeper = new Sweeper(data.paths, data.classify ? {} : { classifyPerPass: 0 });
let queue = Promise.resolve();
/** Aborted by `cancel` (the core is stopping): the running sweep stops and its provider calls are killed. */
const cancel = new AbortController();
const reply = (message: WorkerReply) => port.postMessage(message);

port.on("message", (message: WorkerRequest) => {
  if (message.type === "cancel") {
    cancel.abort();
    return;
  }
  queue = queue.then(async () => {
    if (message.type === "close") {
      sweeper.close();
      port.close();
      return;
    }
    try {
      const outcome = await sweeper.sweep((done, total) => reply({ type: "progress", id: message.id, done, total }), cancel.signal);
      reply({ type: "done", id: message.id, ...outcome });
    } catch (error) {
      reply({ type: "failed", id: message.id, message: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    }
  });
});
