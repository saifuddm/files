import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openDatabase, type Db } from "./db/open.ts";
import { startIngest, type IngestOptions, type IngestService } from "./ingest/service.ts";
import { acquireCoreLock } from "./lock.ts";
import { DB_FILE_NAME, type CorePaths } from "./paths.ts";

export interface Core {
  /** The main thread's connection: reads, and short writes in `transaction()`. */
  db: Db;
  ingest: IngestService;
  close(): Promise<void>;
}

/**
 * Starts the core for a data dir: takes the core lock, migrates the database, and starts the ingest
 * worker. Later phases add the HTTP server and core.json here.
 */
export function openCore(paths: CorePaths, options: IngestOptions = {}): Core {
  mkdirSync(paths.dataDir, { recursive: true });
  const lock = acquireCoreLock(paths.dataDir);
  let db: Db | undefined;
  try {
    db = openDatabase(join(paths.dataDir, DB_FILE_NAME));
    const ingest = startIngest(paths, options);
    const opened = db;
    return {
      db: opened,
      ingest,
      async close() {
        await ingest.close();
        opened.close();
        lock.release();
      },
    };
  } catch (error) {
    db?.close();
    lock.release();
    throw error;
  }
}
