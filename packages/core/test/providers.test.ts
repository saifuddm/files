import { chmodSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { claudeGenerateArgs, claudeProvider, claudeStructuredOutput } from "../src/providers/claude.ts";
import { codexExecArgs, codexMcpOffArgs, codexProvider } from "../src/providers/codex.ts";
import { createProviders, generateJson, OLLAMA_URL, ProviderError } from "../src/providers/index.ts";
import { ollamaProvider, ollamaRequestBody } from "../src/providers/ollama.ts";
import { runProcess } from "../src/providers/process.ts";
import { openDatabase } from "../src/db/open.ts";
import { SettingsStore } from "../src/settings.ts";
import { fakeProvider, fakeProviders, tempDir, write } from "./helpers.ts";

const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false };

/** A fake CLI: a shell script that logs its args, cwd, and stdin under `dir`, then runs `body`. */
function fakeCli(dir: string, body: string): string {
  const path = join(dir, "bin", "cli");
  write(path, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\npwd > "${dir}/cwd"\ncat > "${dir}/stdin"\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("claude command", () => {
  it("runs one non-interactive call with a schema, no tools, sessions, slash commands, MCP, or hooks", () => {
    const args = claudeGenerateArgs({ jsonSchema: schema, model: "sonnet", effort: "low", role: "fix" });
    expect(args).toEqual([
      "-p",
      "--output-format",
      "json",
      "--json-schema",
      JSON.stringify(schema),
      "--model",
      "sonnet",
      "--effort",
      "low",
      "--settings",
      '{"disableAllHooks":true}',
      "--tools",
      "",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--strict-mcp-config",
      "--permission-mode",
      "dontAsk",
    ]);
    // Detection prompts also skip user and project settings (CLAUDE.md, memory).
    expect(claudeGenerateArgs({ jsonSchema: schema, model: "haiku", effort: "low", role: "detect" }).slice(-2)).toEqual(["--setting-sources", ""]);
  });

  it("reads structured_output from a result object or a message list, and reports errors", () => {
    expect(claudeStructuredOutput(JSON.stringify({ type: "result", is_error: false, structured_output: { ok: true } }))).toEqual({ ok: true });
    expect(claudeStructuredOutput(JSON.stringify([{ type: "system" }, { type: "result", structured_output: { ok: false } }]))).toEqual({ ok: false });
    expect(() => claudeStructuredOutput(JSON.stringify({ type: "result", is_error: true, result: "Not logged in" }))).toThrow("Claude CLI failed: Not logged in");
    expect(() => claudeStructuredOutput(JSON.stringify({ type: "result", result: "text" }))).toThrow(/no structured output/);
    expect(() => claudeStructuredOutput("oops")).toThrow(/not JSON/);
  });

  it("sends the prompt on stdin from the run dir, and keeps raw output on failure", async () => {
    const dir = tempDir();
    const runDir = join(dir, "run");
    write(join(runDir, ".keep"), "");
    const ok = claudeProvider({ home: dir, runDir, ollamaUrl: OLLAMA_URL }, fakeCli(dir, `echo '{"type":"result","structured_output":{"ok":true}}'`));
    const reply = await ok.generate({ prompt: "hello", jsonSchema: schema, model: "sonnet", effort: "low", role: "fix", timeoutMs: 10_000 });
    expect(JSON.parse(reply.json)).toEqual({ ok: true });
    expect(readFileSync(join(dir, "stdin"), "utf8")).toBe("hello");
    expect(readFileSync(join(dir, "cwd"), "utf8").trim()).toBe(runDir);
    expect(readFileSync(join(dir, "args"), "utf8")).toContain("--no-session-persistence");

    const failing = claudeProvider({ home: dir, runDir, ollamaUrl: OLLAMA_URL }, fakeCli(dir, `echo '{"type":"result","is_error":true,"result":"Credit balance is too low"}'; exit 1`));
    const error = await failing.generate({ prompt: "x", jsonSchema: schema, model: "sonnet", effort: "low", role: "fix", timeoutMs: 10_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).message).toBe("Claude CLI failed: Credit balance is too low");
    expect((error as ProviderError).raw).toContain("Credit balance");

    const missing = claudeProvider({ home: dir, runDir, ollamaUrl: OLLAMA_URL }, join(dir, "nope"));
    expect(await missing.status()).toMatchObject({ installed: false, signedIn: false });
  });
});

describe("codex command", () => {
  it("runs an ephemeral read-only exec with a schema file and the last message to a file, everything extra off", () => {
    const args = codexExecArgs({ model: "gpt-5.5", effort: "medium", schemaPath: "/run/s.json", outputPath: "/run/o.txt", mcpServers: ["linear", "node_repl"] });
    const pairs = (flag: string) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
    expect(args[0]).toBe("exec");
    expect(args.at(-1)).toBe("-");
    for (const flag of ["--ephemeral", "--skip-git-repo-check"]) expect(args).toContain(flag);
    expect(pairs("-s")).toEqual(["read-only"]);
    expect(pairs("--model")).toEqual(["gpt-5.5"]);
    expect(pairs("--output-schema")).toEqual(["/run/s.json"]);
    expect(pairs("--output-last-message")).toEqual(["/run/o.txt"]);
    expect(pairs("--config")).toEqual([
      "features.connectors=false",
      "features.plugins=false",
      "features.apps=false",
      'mcp_servers={"linear"={enabled=false},"node_repl"={enabled=false}}',
      "mcp_servers.linear.enabled=false",
      "mcp_servers.node_repl.enabled=false",
      'model_reasoning_effort="medium"',
      "features.codex_hooks=false",
      "features.hooks=false",
    ]);
    expect(codexMcpOffArgs([])).toEqual([]);
    expect(codexMcpOffArgs(["a.b"])).toEqual(["--config", 'mcp_servers={"a.b"={enabled=false}}']);
  });

  it("turns off the MCP servers it lists, reads the last message file, and cleans up the run dir", async () => {
    const dir = tempDir();
    const runDir = join(dir, "run");
    write(join(runDir, ".keep"), "");
    const script = `case "$*" in
  *"mcp list --json"*) echo '[{"name":"linear","enabled":true},{"name":"off","enabled":false}]' ;;
  *) out=""; prev=""; for a in "$@"; do [ "$prev" = "--output-last-message" ] && out="$a"; prev="$a"; done; echo '{"ok":true}' > "$out" ;;
esac`;
    const codex = codexProvider({ home: dir, runDir, ollamaUrl: OLLAMA_URL }, fakeCli(dir, script));
    const reply = await codex.generate({ prompt: "hi", jsonSchema: schema, model: "m", effort: "low", role: "fix", timeoutMs: 10_000 });
    expect(JSON.parse(reply.json)).toEqual({ ok: true });
    const args = readFileSync(join(dir, "args"), "utf8").split("\n");
    expect(args).toContain('mcp_servers={"linear"={enabled=false}}');
    expect(args.join(" ")).not.toContain("off");
    expect(readdirSync(runDir)).toEqual([".keep"]);
  });

  it("reads models from the Codex models cache", async () => {
    const home = tempDir();
    write(join(home, ".codex", "models_cache.json"), JSON.stringify({ models: [{ slug: "b", priority: 2 }, { slug: "a", display_name: "A", priority: 1 }, { slug: "h", visibility: "hide" }] }));
    expect(await codexProvider({ home, runDir: home, ollamaUrl: OLLAMA_URL }).models()).toEqual([
      { id: "a", label: "A", isDefault: true, local: false },
      { id: "b", label: "b", isDefault: false, local: false },
    ]);
  });
});

describe("ollama", () => {
  it("posts a json_schema chat completion to localhost and reads the message", async () => {
    expect(ollamaRequestBody({ prompt: "p", jsonSchema: schema, model: "llama3" })).toEqual({
      model: "llama3",
      stream: false,
      messages: [{ role: "user", content: "p" }],
      response_format: { type: "json_schema", json_schema: { name: "tripup_reply", strict: true, schema } },
    });
    const calls: string[] = [];
    const fetchImpl = (async (url: URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    }) as unknown as typeof fetch;
    const ollama = ollamaProvider({ home: "/", runDir: "/", ollamaUrl: OLLAMA_URL }, fetchImpl);
    expect((await ollama.generate({ prompt: "p", jsonSchema: schema, model: "m", effort: "low", role: "detect", timeoutMs: 1000 })).json).toBe('{"ok":true}');
    expect(calls).toEqual(["http://localhost:11434/v1/chat/completions"]);
    const down = ollamaProvider({ home: "/", runDir: "/", ollamaUrl: OLLAMA_URL }, (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch);
    expect(await down.status()).toMatchObject({ installed: false, local: true });
  });

  it("treats only downloaded models without a remote as local, and picks only those by default", async () => {
    const tags = {
      models: [
        { name: "gpt-oss:120b-cloud", size: 384, remote_model: "gpt-oss:120b", remote_host: "https://ollama.com:443" },
        { name: "qwen3-coder:480b-cloud", size: 382 },
        { name: "remote-ish:latest", size: 5_000_000_000, remote_host: "https://example.com" },
        { name: "llama3.2:latest", size: 2_019_393_189 },
      ],
    };
    const fetchImpl = (async (url: URL) => new Response(JSON.stringify(String(url).endsWith("/api/tags") ? tags : { version: "0.12.0" }))) as unknown as typeof fetch;
    const ollama = ollamaProvider({ home: "/", runDir: "/", ollamaUrl: OLLAMA_URL }, fetchImpl);
    expect((await ollama.models()).map((m) => [m.id, m.local, m.isDefault])).toEqual([
      ["gpt-oss:120b-cloud", false, false],
      ["qwen3-coder:480b-cloud", false, false],
      ["remote-ish:latest", false, false],
      ["llama3.2:latest", true, true],
    ]);
    expect(await ollama.defaultModel("detect")).toBe("llama3.2:latest");
    expect(await ollama.isLocalModel("gpt-oss:120b-cloud")).toBe(false);
    expect(await ollama.isLocalModel("llama3.2")).toBe(true);
    expect(await ollama.isLocalModel("not-pulled")).toBe(false);

    // Only cloud models: no automatic detect provider; choosing one explicitly needs an acknowledgement.
    const cloudOnly = ollamaProvider({ home: "/", runDir: "/", ollamaUrl: OLLAMA_URL }, (async (url: URL) =>
      new Response(JSON.stringify(String(url).endsWith("/api/tags") ? { models: tags.models.slice(0, 2) } : { version: "0.12.0" }))) as unknown as typeof fetch);
    const settings = new SettingsStore(openDatabase(join(tempDir(), "t.db")), fakeProviders({ ollama: cloudOnly }));
    expect(await settings.resolve("detect")).toBeNull();
    await settings.set({ detect: { provider: "ollama", model: "gpt-oss:120b-cloud" } });
    expect(await settings.resolve("detect")).toMatchObject({ model: "gpt-oss:120b-cloud", local: false });
  });
});

describe("generateJson", () => {
  const Reply = z.strictObject({ ok: z.boolean() });
  it("retries once after a bad reply, then keeps the last raw output", async () => {
    const retried = fakeProvider("claude", ['{"ok":"no"}', '{"ok":true}']);
    const requests: Array<Record<string, unknown>> = [];
    const generate = retried.generate.bind(retried);
    retried.generate = (request) => (requests.push(request.jsonSchema), generate(request));
    expect(await generateJson(retried, { prompt: "p", schema: Reply, model: "m", effort: "low", role: "fix" })).toEqual({ value: { ok: true }, raw: 'raw:{"ok":true}' });
    // Claude's --json-schema validator rejects the draft 2020-12 `$schema` key zod adds.
    expect(requests[0]).not.toHaveProperty("$schema");
    expect(requests[0]).toMatchObject({ type: "object", required: ["ok"] });
    const failing = fakeProvider("claude", ["not json", new ProviderError("timed out", "partial")]);
    const error = await generateJson(failing, { prompt: "p", schema: Reply, model: "m", effort: "low", role: "fix" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: "timed out", raw: "partial" });
    expect(failing.prompts).toHaveLength(2);
  });
});

describe("runProcess", () => {
  it("decodes output as a UTF-8 stream, so a character split across chunks stays whole", async () => {
    const script = "process.stdout.write(Buffer.from([0xe2])); setTimeout(() => process.stdout.write(Buffer.from([0x82, 0xac, 0x0a])), 50);";
    const result = await runProcess(process.execPath, ["-e", script], { cwd: tempDir(), timeoutMs: 10_000 });
    expect(result.stdout).toBe("€\n");
  });

  it("kills the process group when its signal aborts", async () => {
    const dir = tempDir();
    const controller = new AbortController();
    const started = Date.now();
    const running = runProcess("/bin/sh", ["-c", `sleep 30 & echo $! > "${dir}/child"; wait`], { cwd: dir, timeoutMs: 60_000, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    expect(await running).toMatchObject({ cancelled: true, timedOut: false, exitCode: null });
    expect(Date.now() - started).toBeLessThan(5000);
    const child = Number(readFileSync(join(dir, "child"), "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(() => process.kill(child, 0)).toThrow();
  });

  it("kills the whole process group on timeout", async () => {
    const dir = tempDir();
    const started = Date.now();
    const result = await runProcess("/bin/sh", ["-c", `sleep 30 & echo $! > "${dir}/child"; wait`], { cwd: dir, timeoutMs: 200 });
    expect(result).toMatchObject({ timedOut: true, exitCode: null });
    expect(Date.now() - started).toBeLessThan(5000);
    const child = Number(readFileSync(join(dir, "child"), "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(() => process.kill(child, 0)).toThrow();
  });
});

/** Real CLI calls: opt-in, since they use the signed-in subscriptions. */
describe.runIf(process.env.TRIPUP_LIVE_PROVIDERS === "1")("live providers", () => {
  const Reply = z.strictObject({ answer: z.string() });
  for (const id of ["claude", "codex"] as const) {
    it(`${id} answers with structured output`, async () => {
      // A fixed dir, as the core uses: Claude creates an (empty) project folder per cwd under ~/.claude/projects.
      const runDir = join(tmpdir(), "tripup-live-provider-run");
      mkdirSync(runDir, { recursive: true });
      const provider = createProviders({ home: homedir(), runDir, ollamaUrl: OLLAMA_URL })[id];
      const status = await provider.status();
      expect(status).toMatchObject({ installed: true, signedIn: true });
      const model = (await provider.defaultModel("detect"))!;
      const reply = await generateJson(provider, { prompt: 'Reply with answer set to "pong".', schema: Reply, model, effort: "low", role: "detect" });
      expect(reply.value.answer.toLowerCase()).toContain("pong");
    }, 180_000);
  }
});
