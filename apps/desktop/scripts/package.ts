/**
 * Packages an unsigned (ad hoc signed) Tripup.app for Apple silicon into `out/Tripup-darwin-arm64/Tripup.app`.
 * Everything the app runs is bundled into dist/ (scripts/build.ts), so the app carries no
 * node_modules. asar is off so the core's ingest worker loads as a plain file.
 *
 *   pnpm --filter @tripup/desktop package
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { packager } from "@electron/packager";

const root = dirname(import.meta.dirname);
const out = join(root, "out");
const stage = join(out, "stage");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string; devDependencies: Record<string, string> };

execFileSync(process.execPath, [join(root, "scripts", "build.ts")], { stdio: "inherit" });

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
cpSync(join(root, "dist"), stage, { recursive: true });
writeFileSync(join(stage, "package.json"), JSON.stringify({ name: "tripup", productName: "Tripup", version: pkg.version, main: "main.cjs" }, null, 2));

const [appPath] = await packager({
  dir: stage,
  out,
  name: "Tripup",
  executableName: "Tripup",
  platform: "darwin",
  arch: "arm64",
  electronVersion: pkg.devDependencies.electron!,
  appBundleId: "dev.tripup.app",
  appVersion: pkg.version,
  appCategoryType: "public.app-category.developer-tools",
  asar: false,
  prune: false,
  overwrite: true,
});
rmSync(stage, { recursive: true, force: true });
const app = join(appPath!, "Tripup.app");
// No Developer ID: sign ad hoc, which Apple silicon requires for the renamed, re-plisted bundle to launch.
execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "inherit" });
console.log(`packaged ${app}`);
