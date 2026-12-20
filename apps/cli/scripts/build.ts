/**
 * Bundles the CLI into `dist/tripup.mjs` (one runnable file with a node shebang) and the core's
 * ingest worker into `dist/ingest-worker.mjs` next to it, which the bundled CLI passes to the core
 * as `workerUrl` (src/connection.ts). Node built-ins (node:sqlite included) stay external.
 *
 *   pnpm --filter @tripup/cli build [--outdir <dir>]
 */
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";

const root = dirname(import.meta.dirname);
const args = process.argv.slice(2);
const outdir = args.includes("--outdir") ? resolve(args[args.indexOf("--outdir") + 1]!) : join(root, "dist");
mkdirSync(outdir, { recursive: true });

// CommonJS dependencies of the MCP SDK call require(); give ESM output one.
const requireShim = `import { createRequire as __tripupCreateRequire } from "node:module"; const require = __tripupCreateRequire(import.meta.url);`;
const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  logLevel: "warning",
  legalComments: "none",
} as const;

await Promise.all([
  build({
    ...common,
    entryPoints: [join(root, "src", "main.ts")],
    outfile: join(outdir, "tripup.mjs"),
    banner: { js: `#!/usr/bin/env node\n${requireShim}` },
    define: { __TRIPUP_BUNDLE__: "true" },
  }),
  build({
    ...common,
    entryPoints: [join(root, "..", "..", "packages", "core", "src", "ingest", "worker.ts")],
    outfile: join(outdir, "ingest-worker.mjs"),
    banner: { js: requireShim },
  }),
]);
chmodSync(join(outdir, "tripup.mjs"), 0o755);
console.log(`built ${join(outdir, "tripup.mjs")} and ingest-worker.mjs`);
