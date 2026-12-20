/**
 * `pnpm dev`: Vite's dev server for the web UI plus Electron loading it, with the core in its
 * utilityProcess as in the packaged app. Quitting Electron stops Vite.
 */
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { DEV_ORIGIN } from "../src/ipc.ts";

const root = dirname(import.meta.dirname);
const repo = resolve(root, "..", "..");

execFileSync(process.execPath, [join(root, "scripts", "build.ts"), "--no-renderer"], { stdio: "inherit" });

// Vite's own binary (not `pnpm dev`), so stopping it on quit is not reported as a failed run.
const web = join(repo, "apps", "web");
const vite = spawn(join(web, "node_modules", ".bin", "vite"), [], { cwd: web, stdio: "inherit" });
const stopVite = () => {
  if (vite.exitCode === null) vite.kill("SIGTERM");
};
process.on("SIGINT", stopVite);
process.on("SIGTERM", stopVite);

async function waitForVite() {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(DEV_ORIGIN)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Vite did not start on ${DEV_ORIGIN}`);
}

await waitForVite();
const electron = createRequire(import.meta.url)("electron") as string;
const app = spawn(electron, [join(root, "dist", "main.cjs")], { stdio: "inherit", env: { ...process.env, TRIPUP_DEV_URL: DEV_ORIGIN } });
app.on("exit", (code) => {
  stopVite();
  process.exitCode = code ?? 0;
});
