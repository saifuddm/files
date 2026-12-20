import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Effort, ModelInfo, ProviderStatus } from "@tripup/contracts";
import { runProcess } from "./process.ts";
import { ProviderError, STATUS_TIMEOUT_MS, versionOf, type GenerateReply, type GenerateRequest, type Provider, type ProviderEnv } from "./provider.ts";

/**
 * Codex CLI, the user's signed-in ChatGPT account. Modeled on T3 Code's CodexTextGeneration: one
 * `codex exec --ephemeral` call in a read-only sandbox, with plugins, apps, hooks, and every MCP
 * server turned off, a JSON schema file, and the last message written to a file.
 */

const MCP_LIST_TIMEOUT_MS = 10_000;
/** Plugins and apps add MCP servers; `--config` overrides win over the user's config. */
const NO_PLUGIN_ARGS = ["--config", "features.connectors=false", "--config", "features.plugins=false", "--config", "features.apps=false"];

/** `mcp_servers={…}` merges into the user's table, so each enabled server is turned off by name. */
export function codexMcpOffArgs(servers: readonly string[]): string[] {
  if (servers.length === 0) return [];
  const table = `mcp_servers={${servers.map((name) => `${JSON.stringify(name)}={enabled=false}`).join(",")}}`;
  // Codex splits dotted keys on every dot, so only plain names also get the dotted form.
  const dotted = servers.filter((name) => !name.includes(".") && !name.includes("=")).flatMap((name) => ["--config", `mcp_servers.${name}.enabled=false`]);
  return ["--config", table, ...dotted];
}

/** The `codex` arguments for one generation; the prompt goes on stdin (`-`). */
export function codexExecArgs(request: { model: string; effort: Effort; schemaPath: string; outputPath: string; mcpServers: readonly string[] }): string[] {
  return [
    "exec",
    ...NO_PLUGIN_ARGS,
    ...codexMcpOffArgs(request.mcpServers),
    "--ephemeral",
    "--skip-git-repo-check",
    "-s",
    "read-only",
    "--model",
    request.model,
    "--config",
    `model_reasoning_effort="${request.effort}"`,
    "--config",
    "features.codex_hooks=false",
    "--config",
    "features.hooks=false",
    "--output-schema",
    request.schemaPath,
    "--output-last-message",
    request.outputPath,
    "-",
  ];
}

const ModelsCache = z.object({
  models: z.array(z.object({ slug: z.string(), display_name: z.string().optional(), visibility: z.string().optional(), priority: z.number().optional() })),
});
const McpList = z.array(z.object({ name: z.string(), enabled: z.boolean() }));

export function codexProvider(env: ProviderEnv, binary = "codex"): Provider {
  const run = (args: string[], options: { stdin?: string; timeoutMs: number; signal?: AbortSignal }) => runProcess(binary, args, { cwd: env.runDir, env: env.env, ...options });

  const models = async (): Promise<ModelInfo[]> => {
    let cache: z.infer<typeof ModelsCache>;
    try {
      cache = ModelsCache.parse(JSON.parse(readFileSync(join(env.home, ".codex", "models_cache.json"), "utf8")));
    } catch {
      return [];
    }
    const listed = cache.models.filter((model) => model.visibility !== "hide").sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
    return listed.map((model, i) => ({ id: model.slug, label: model.display_name ?? model.slug, isDefault: i === 0, local: false }));
  };

  /** Without the list no override could turn every server off, so the call fails instead. */
  const enabledMcpServers = async (signal: AbortSignal | undefined): Promise<string[]> => {
    const result = await run([...NO_PLUGIN_ARGS, "mcp", "list", "--json"], { timeoutMs: MCP_LIST_TIMEOUT_MS, ...(signal ? { signal } : {}) });
    if (result.cancelled) throw new ProviderError("Codex CLI call cancelled: the core is stopping", null);
    const parsed = result.exitCode === 0 ? McpList.safeParse(safeJson(result.stdout)) : null;
    if (!parsed?.success) throw new ProviderError("Codex could not list its MCP servers to turn them off", [result.stdout, result.stderr].join("\n"));
    return parsed.data.filter((server) => server.enabled).map((server) => server.name);
  };

  return {
    id: "codex",
    local: false,
    async status(): Promise<ProviderStatus> {
      const version = await run(["--version"], { timeoutMs: STATUS_TIMEOUT_MS });
      if (version.exitCode !== 0) {
        return { id: "codex", installed: false, signedIn: false, version: null, local: false, detail: version.spawnError ?? "`codex --version` failed" };
      }
      const login = await run(["login", "status"], { timeoutMs: STATUS_TIMEOUT_MS });
      const signedIn = login.exitCode === 0 && /logged in/i.test(login.stdout + login.stderr);
      return { id: "codex", installed: true, signedIn, version: versionOf(version.stdout), local: false, detail: signedIn ? null : "Not signed in: run `codex login`." };
    },
    models,
    async isLocalModel() {
      return false;
    },
    async defaultModel() {
      return (await models())[0]?.id ?? null;
    },
    async generate(request: GenerateRequest): Promise<GenerateReply> {
      const id = randomUUID();
      const schemaPath = join(env.runDir, `codex-schema-${id}.json`);
      const outputPath = join(env.runDir, `codex-output-${id}.txt`);
      try {
        writeFileSync(schemaPath, JSON.stringify(request.jsonSchema));
        const args = codexExecArgs({ model: request.model, effort: request.effort, schemaPath, outputPath, mcpServers: await enabledMcpServers(request.signal) });
        const result = await run(args, { stdin: request.prompt, timeoutMs: request.timeoutMs, ...(request.signal ? { signal: request.signal } : {}) });
        let output = "";
        try {
          output = readFileSync(outputPath, "utf8");
        } catch {
          // Missing when the run failed before answering.
        }
        const raw = [output, result.stderr && `--- stderr ---\n${result.stderr.slice(-4000)}`].filter(Boolean).join("\n");
        if (result.cancelled) throw new ProviderError("Codex CLI call cancelled: the core is stopping", raw);
        if (result.timedOut) throw new ProviderError(`Codex CLI timed out after ${Math.round(request.timeoutMs / 1000)} s`, raw);
        if (result.spawnError) throw new ProviderError(`Codex CLI could not start: ${result.spawnError}`, raw);
        if (result.exitCode !== 0) throw new ProviderError(`Codex CLI exited with code ${result.exitCode}: ${(result.stderr || result.stdout).trim().slice(-500)}`, raw);
        if (!output.trim()) throw new ProviderError("Codex wrote no final message", raw);
        return { json: output, raw };
      } finally {
        rmSync(schemaPath, { force: true });
        rmSync(outputPath, { force: true });
      }
    },
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
