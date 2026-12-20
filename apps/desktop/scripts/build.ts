/**
 * Builds the desktop app into `dist/`:
 *   main.cjs         Electron main (CommonJS, electron external)
 *   preload.cjs      sandboxed preload (CommonJS, electron only)
 *   core.mjs         the core's utilityProcess entry, with @tripup/core bundled in
 *   core-worker.mjs  the core's ingest worker, which core.mjs passes to startCore as workerUrl
 *   renderer/        the web UI's Vite build (skipped with --no-renderer)
 *
 *   pnpm --filter @tripup/desktop build [--no-renderer] [--outdir <dir>]
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { build, type BuildOptions } from "esbuild";

const root = dirname(import.meta.dirname);
const repo = resolve(root, "..", "..");
const args = process.argv.slice(2);
const outdir = args.includes("--outdir") ? resolve(args[args.indexOf("--outdir") + 1]!) : join(root, "dist");
const withRenderer = !args.includes("--no-renderer");

rmSync(outdir, { recursive: true, force: true });
mkdirSync(outdir, { recursive: true });

// Bundled CommonJS dependencies may call require(); give the ESM bundles one.
const requireShim = `import { createRequire as __tripupCreateRequire } from "node:module"; const require = __tripupCreateRequire(import.meta.url);`;
const common: BuildOptions = { bundle: true, platform: "node", target: "node24", logLevel: "warning", legalComments: "none", sourcemap: "linked" };

await Promise.all([
  build({ ...common, entryPoints: [join(root, "src", "main.ts")], outfile: join(outdir, "main.cjs"), format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: [join(root, "src", "preload.ts")], outfile: join(outdir, "preload.cjs"), format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: [join(root, "src", "core-process.ts")], outfile: join(outdir, "core.mjs"), format: "esm", banner: { js: requireShim } }),
  build({
    ...common,
    entryPoints: [join(repo, "packages", "core", "src", "ingest", "worker.ts")],
    outfile: join(outdir, "core-worker.mjs"),
    format: "esm",
    banner: { js: requireShim },
  }),
]);

if (withRenderer) {
  execFileSync("pnpm", ["--filter", "@tripup/web", "build"], { cwd: repo, stdio: "inherit" });
  cpSync(join(repo, "apps", "web", "dist"), join(outdir, "renderer"), { recursive: true });
}
console.log(`built ${outdir}${withRenderer ? "" : " (no renderer)"}`);
