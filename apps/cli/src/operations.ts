import { existsSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { ApiError, parseScopeKey, scopeKey, type ApiClient, type FixProposal, type Scope, type ScopeSummary } from "@tripup/contracts";
import { CliError, usageError } from "./context.ts";

/** Lookups the CLI commands and the MCP tools share. */

/**
 * A scope from what a person or agent typed: `global`, `project:<id>`, a project id, a project
 * name, or a path inside a project (`.` for the current one). Returns the scope key.
 */
export async function resolveScope(client: ApiClient, text: string | undefined): Promise<string | undefined> {
  if (text === undefined || text === "") return undefined;
  if (parseScopeKey(text)) return text;
  const scopes = await client.scopes();
  const projects = scopes.filter((scope) => scope.root !== null);
  if (/^\d+$/.test(text)) {
    const byId = projects.find((scope) => scope.key === `project:${text}`);
    if (byId) return byId.key;
  }
  const byName = projects.filter((scope) => scope.label.toLowerCase() === text.toLowerCase());
  if (byName.length === 1) return byName[0]!.key;
  if (byName.length > 1) throw usageError(`${byName.length} projects are named ${text}: use one of ${byName.map((s) => s.key).join(", ")}`);
  const path = resolve(text);
  if (existsSync(path)) {
    const real = realpathSync(path);
    const containing = projects
      .filter((scope) => real === scope.root || real.startsWith(scope.root! + sep))
      .sort((a, b) => b.root!.length - a.root!.length)[0];
    if (containing) return containing.key;
  }
  throw usageError(`no scope ${JSON.stringify(text)}: use global, project:<id>, a project name, or a path in a project (see \`tripup scopes\`)`);
}

/** A trip-up key from a full key or a unique prefix of at least 4 characters (lists show 8). */
export async function resolveTripupKey(client: ApiClient, text: string): Promise<string> {
  try {
    return (await client.tripup(text)).key;
  } catch (error) {
    if (!(error instanceof ApiError && error.code === "not_found") || !/^[0-9a-f]{4,}$/i.test(text)) throw error;
  }
  const matches = (await client.tripups()).filter((tripup) => tripup.key.startsWith(text.toLowerCase()));
  if (matches.length === 1) return matches[0]!.key;
  if (matches.length > 1) throw usageError(`trip-up prefix ${text} matches ${matches.length} trip-ups; give more characters`);
  throw new CliError("not_found", `no trip-up ${text} (see \`tripup tripups\`)`);
}

export function parseId(text: string | undefined, what: string): number {
  const id = Number(text);
  if (!text || !Number.isInteger(id) || id <= 0) throw usageError(`${what} must be a positive integer, got ${JSON.stringify(text ?? "")}`);
  return id;
}

/** Polls a proposal until it leaves `generating` (fix generation runs up to 300 s per try, with one retry). */
export async function waitForFix(client: ApiClient, id: number, options: { intervalMs?: number; timeoutMs?: number } = {}): Promise<FixProposal> {
  const deadline = Date.now() + (options.timeoutMs ?? 11 * 60 * 1000);
  for (;;) {
    const fix = await client.fix(id);
    if (fix.status !== "generating") return fix;
    if (Date.now() > deadline) throw new CliError("provider_failed", `fix ${id} is still generating; check later with \`tripup fix show ${id}\``);
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 500));
  }
}

/** Generation needs an acknowledged prompt for non-local providers; say how to give it. */
export function ackHint(error: unknown, scope: Scope): unknown {
  if (error instanceof ApiError && error.code === "ack_required") {
    return new CliError(
      "ack_required",
      `${error.message}. A person must review the prompt and acknowledge it in a terminal: tripup ack fix ${scopeKey(scope)}`,
    );
  }
  return error;
}

export const scopeLabels = (scopes: ScopeSummary[]) => new Map(scopes.map((scope) => [scope.key, scope.label]));
