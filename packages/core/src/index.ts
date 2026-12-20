export { connectToCore } from "./client.ts";
export { CORE_VERSION, startCore, type Core, type CoreOptions } from "./core.ts";
export { CORE_INFO_FILE_NAME, readCoreInfo } from "./core-info.ts";
export { acquireCore, holdCore, ownerGone, type Acquired, type AcquireOptions, type Connection, type CoreHolder } from "./holder.ts";
export { CoreLockedError } from "./lock.ts";
export { openDatabase, transaction, type Db } from "./db/open.ts";
export type { IngestOptions, IngestService } from "./ingest/service.ts";
export { DATA_DIR_ENV, DB_FILE_NAME, defaultDataDir, providerRunDir, type CorePaths } from "./paths.ts";
