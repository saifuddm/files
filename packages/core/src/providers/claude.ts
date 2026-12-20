import type { Effort, ModelInfo, ProviderRole, ProviderStatus } from "@tripup/contracts";
import { runProcess } from "./process.ts";
import { ProviderError, STATUS_TIMEOUT_MS, versionOf, type GenerateReply, type GenerateRequest, type Provider, type ProviderEnv } from "./provider.ts";

/**
 * Claude Code CLI, the user's signed-in subscription. Modeled on T3 Code's ClaudeTextGeneration:
 * one `claude -p` call with a JSON schema, no tools, no session file, no slash commands, no MCP
 * servers, hooks off, prompt on stdin, in the fixed provider run dir.
 */

const MODELS: ModelInfo[] = [
  { id: "sonnet", label: "Sonnet (latest)", isDefault: true, local: false },
  { id: "opus", label: "Opus (latest)", isDefault: false, local: false },
  { id: "fable", label: "Fable (latest)", isDefault: false, local: false },
  { id: "haiku", label: "Haiku (latest)", isDefault: false, local: false },
];

/** The `claude` arguments for one generation. `detect` calls also skip user and project settings. */
export function claudeGenerateArgs(request: { jsonSchema: Record<string, unknown>; model: string; effort: Effort; role: ProviderRole }): string[] {
  return [
    "-p",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(request.jsonSchema),
    "--model",
    request.model,
    "--effort",
    request.effort,
    "--settings",
    JSON.stringify({ disableAllHooks: true }),
    "--tools",
    "",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--permission-mode",
    "dontAsk",
    ...(request.role === "detect" ? ["--setting-sources", ""] : []),
  ];
}

/** The structured output from `--output-format json`: one result object, or a list ending in one. */
export function claudeStructuredOutput(stdout: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new ProviderError("Claude CLI printed something that is not JSON", stdout);
  }
  const messages = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
  const result = messages.findLast((message) => message && (message.type === "result" || "structured_output" in message));
  if (!result) throw new ProviderError("Claude CLI returned no result", stdout);
  if (result.is_error === true) {
    const errors = Array.isArray(result.errors) ? (result.errors as unknown[]).filter((e) => typeof e === "string").join("\n") : "";
    throw new ProviderError(`Claude CLI failed: ${String(result.result || errors || result.subtype || "error")}`, stdout);
  }
  if (result.structured_output === undefined || result.structured_output === null) throw new ProviderError("Claude returned no structured output", stdout);
  return result.structured_output;
}

export function claudeProvider(env: ProviderEnv, binary = "claude"): Provider {
  const run = (args: string[], options: { stdin?: string; timeoutMs: number; signal?: AbortSignal }) => runProcess(binary, args, { cwd: env.runDir, env: env.env, ...options });
  return {
    id: "claude",
    local: false,
    async status(): Promise<ProviderStatus> {
      const version = await run(["--version"], { timeoutMs: STATUS_TIMEOUT_MS });
      if (version.exitCode !== 0) {
        return { id: "claude", installed: false, signedIn: false, version: null, local: false, detail: version.spawnError ?? "`claude --version` failed" };
      }
      const auth = await run(["auth", "status", "--json"], { timeoutMs: STATUS_TIMEOUT_MS });
      let signedIn = false;
      try {
        signedIn = auth.exitCode === 0 && (JSON.parse(auth.stdout) as { loggedIn?: unknown }).loggedIn === true;
      } catch {
        signedIn = false;
      }
      return {
        id: "claude",
        installed: true,
        signedIn,
        version: versionOf(version.stdout),
        local: false,
        detail: signedIn ? null : "Not signed in: run `claude auth login`.",
      };
    },
    async models() {
      return MODELS;
    },
    async isLocalModel() {
      return false;
    },
    async defaultModel(role) {
      return role === "detect" ? "haiku" : "sonnet";
    },
    async generate(request: GenerateRequest): Promise<GenerateReply> {
      const result = await run(claudeGenerateArgs(request), { stdin: request.prompt, timeoutMs: request.timeoutMs, ...(request.signal ? { signal: request.signal } : {}) });
      const raw = [result.stdout, result.stderr].filter(Boolean).join("\n--- stderr ---\n");
      if (result.cancelled) throw new ProviderError("Claude CLI call cancelled: the core is stopping", raw);
      if (result.timedOut) throw new ProviderError(`Claude CLI timed out after ${Math.round(request.timeoutMs / 1000)} s`, raw);
      if (result.spawnError) throw new ProviderError(`Claude CLI could not start: ${result.spawnError}`, raw);
      if (result.exitCode !== 0) {
        // Claude reports errors as JSON on stdout; fall back to stderr.
        try {
          claudeStructuredOutput(result.stdout);
        } catch (error) {
          if (error instanceof ProviderError && error.message.startsWith("Claude CLI failed")) throw new ProviderError(error.message, raw);
        }
        throw new ProviderError(`Claude CLI exited with code ${result.exitCode}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`, raw);
      }
      return { json: JSON.stringify(claudeStructuredOutput(result.stdout)), raw };
    },
  };
}
