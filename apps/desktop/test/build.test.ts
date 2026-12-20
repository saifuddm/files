import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_ORIGIN } from "../src/ipc.ts";
import { contentSecurityPolicy, isExternalUrl, originOf, resolveInside } from "../src/security.ts";

const root = join(import.meta.dirname, "..");
let out: string;

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "tripup-desktop-build-"));
  execFileSync(process.execPath, [join(root, "scripts", "build.ts"), "--no-renderer", "--outdir", out], { stdio: "pipe" });
}, 60_000);
afterAll(() => rmSync(out, { recursive: true, force: true }));

/** Every module a CommonJS bundle still requires at run time. */
const requires = (file: string) => [...readFileSync(file, "utf8").matchAll(/\brequire\("([^"]+)"\)/g)].map((m) => m[1]!);
const builtin = (name: string) => name.startsWith("node:") || builtinModules.includes(name);

describe("desktop bundle", () => {
  it("emits main, preload, the core process, and its ingest worker", () => {
    for (const file of ["main.cjs", "preload.cjs", "core.mjs", "core-worker.mjs"]) expect(existsSync(join(out, file)), file).toBe(true);
  });

  it("leaves only electron and Node built-ins to resolve in main", () => {
    expect(requires(join(out, "main.cjs")).filter((name) => name !== "electron" && !builtin(name))).toEqual([]);
  });

  it("gives the sandboxed preload nothing but electron", () => {
    expect(requires(join(out, "preload.cjs"))).toEqual(["electron"]);
  });

  it("bundles the core and points it at the bundled worker", () => {
    const core = readFileSync(join(out, "core.mjs"), "utf8");
    expect(core).toContain("core-worker.mjs");
    expect(core).not.toMatch(/from "@tripup\//);
    const worker = readFileSync(join(out, "core-worker.mjs"), "utf8");
    expect(worker).not.toMatch(/from "@tripup\//);
  });
});

describe("renderer security", () => {
  it("allows no inline script or style in production", () => {
    const csp = contentSecurityPolicy(false);
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src http://127.0.0.1:*");
  });

  it("serves only files inside the renderer directory", () => {
    expect(resolveInside("/app/renderer", "/assets/index.js")).toBe("/app/renderer/assets/index.js");
    expect(resolveInside("/app/renderer", "/../main.cjs")).toBeNull();
    expect(resolveInside("/app/renderer", "/%2e%2e/main.cjs")).toBeNull();
    expect(resolveInside("/app/renderer", "/%E0%A4%A")).toBeNull();
  });

  it("names the app's custom-scheme origin, which URL.origin cannot", () => {
    expect(originOf(`${APP_ORIGIN}/index.html`)).toBe("tripup://app");
    expect(originOf("http://127.0.0.1:5733/x")).toBe("http://127.0.0.1:5733");
  });

  it("opens only web and mail links outside", () => {
    expect(isExternalUrl("https://example.com")).toBe(true);
    expect(isExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isExternalUrl("javascript:alert(1)")).toBe(false);
  });
});
