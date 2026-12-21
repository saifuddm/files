import type { ParseArgsOptionsConfig } from "node:util";
import { ApiError, FileKind, fixableMembers, ProviderId, ProviderRole, scopeKey, type ApiClient, type PromptPreview, type Settings, type SettingsPatch } from "@tripup/contracts";
import { acquireCore, connectToCore, CoreLockedError, type Core } from "@tripup/core";
import { coreOptionsFor, LOCK_WAIT_MS, viaNote, withCore } from "./connection.ts";
import { CliError, usageError, type Context } from "./context.ts";
import { shortKey, table, tildify } from "./format.ts";
import { runMcpServer } from "./mcp.ts";
import { ackHint, parseId, resolveScope, resolveTripupKey, scopeLabels, waitForFix } from "./operations.ts";
import * as render from "./render.ts";

/** The `tripup` commands (docs/ARCHITECTURE.md, API, app, CLI). Each returns its data and its human text. */

export interface Args {
  values: Record<string, string | boolean | undefined>;
  positionals: string[];
  json: boolean;
}

export interface Outcome {
  /** The envelope's `data` under --json. */
  data: unknown;
  /** Human output on stdout. */
  human: string;
  /** Human notes on stderr (how the core was reached). */
  notes?: Array<string | null>;
}

export interface Command {
  /** Command words: `["fix", "generate"]`. */
  path: string[];
  /** Arguments after the command words, for help. */
  args: string;
  summary: string;
  options?: ParseArgsOptionsConfig;
  /** Positional count: [min, max]. */
  arity: [number, number];
  /** Runs for its group's first word alone (`tripup settings` is `tripup settings get`). */
  groupDefault?: boolean;
  /** Returns null when the command printed its own output (serve, mcp). */
  run(ctx: Context, args: Args): Promise<Outcome | null>;
}

const scopeOption = { scope: { type: "string" } } as const satisfies ParseArgsOptionsConfig;
const str = (args: Args, name: string) => (typeof args.values[name] === "string" ? (args.values[name] as string) : undefined);

/** Fix apply and revert write files, and ack sends data off the Mac: a person confirms at a terminal. */
function requireTerminal(ctx: Context, args: Args, what: string): void {
  if (args.json || !ctx.io.interactive) {
    throw new CliError("conflict", `${what} needs a person to confirm at an interactive terminal; it never runs under --json or without a TTY`);
  }
}

async function confirmAtTerminal(ctx: Context, args: Args, what: string, question: string, preview: () => string): Promise<void> {
  requireTerminal(ctx, args, what);
  ctx.io.stdout(preview());
  if (!(await ctx.io.confirm(question))) throw new CliError("conflict", `${what}: not confirmed, nothing changed`);
}

async function labels(client: ApiClient) {
  return scopeLabels(await client.scopes());
}

export const COMMANDS: Command[] = [
  {
    path: ["status"],
    args: "",
    summary: "Show the core: version, data dir, last scan, and counts",
    arity: [0, 0],
    run: (ctx) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const status = await client.status();
        return { data: status, human: render.statusText(status), notes: [viaNote(via)] };
      }),
  },
  {
    path: ["scan"],
    args: "",
    summary: "Read new agent logs and documents and detect trip-ups now",
    arity: [0, 0],
    run: (ctx) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const stats = await client.scan();
        return {
          data: stats,
          human: render.scanText(stats),
          notes: [via === "in_process" ? "No Tripup core was running: started one in this process for the scan; it stopped when the scan finished." : null],
        };
      }),
  },
  {
    path: ["scopes"],
    args: "",
    summary: "List the scopes: global skills, then one per project",
    arity: [0, 0],
    run: (ctx) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const scopes = await client.scopes();
        return { data: scopes, human: render.scopesText(scopes), notes: [viaNote(via)] };
      }),
  },
  {
    path: ["tripups"],
    args: "[--scope global|<project>]",
    summary: "List trip-ups, most sessions first",
    options: scopeOption,
    arity: [0, 0],
    run: (ctx, args) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const tripups = await client.tripups(await resolveScope(client, str(args, "scope")));
        return { data: tripups, human: render.tripupsText(tripups, await labels(client)), notes: [viaNote(via)] };
      }),
  },
  {
    path: ["tripup", "show"],
    args: "<key>",
    summary: "Show one trip-up: explanation, evidence, where it happens",
    arity: [1, 1],
    run: (ctx, args) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const detail = await client.tripup(await resolveTripupKey(client, args.positionals[0]!));
        return { data: detail, human: render.tripupText(detail, await labels(client)), notes: [viaNote(via)] };
      }),
  },
  {
    path: ["files"],
    args: "--scope <project> [--kind code|test|docs|config|instructions|skill]",
    summary: "Files: every file agents read or edited in a project, with the corrections that blamed it",
    options: { ...scopeOption, kind: { type: "string" } } as const satisfies ParseArgsOptionsConfig,
    arity: [0, 0],
    run: (ctx, args) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const scope = await resolveScope(client, str(args, "scope"));
        if (!scope?.startsWith("project:")) throw usageError("files needs --scope <project>: a project id or name, or a path inside it");
        const kindText = str(args, "kind");
        const kind = kindText === undefined ? undefined : FileKind.safeParse(kindText);
        if (kind && !kind.success) throw usageError(`kind must be one of ${FileKind.options.join(", ")}`);
        const files = await client.files(scope, kind?.data);
        return { data: files, human: render.filesText(files), notes: [viaNote(via)] };
      }),
  },
  {
    path: ["usage"],
    args: "[--scope global|<project>]",
    summary: "Skills and docs: touches and reads per document, by agent",
    options: scopeOption,
    arity: [0, 0],
    run: (ctx, args) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const usage = await client.usage(await resolveScope(client, str(args, "scope")));
        return { data: usage, human: render.usageText(usage, await labels(client)), notes: [viaNote(via)] };
      }),
  },
  {
    path: ["fix", "generate"],
    args: "<tripup> [--member <skill dir>] [--escalate-from <fix id>] [--wait]",
    summary: "Generate a fix with the fix provider (never applies it); a roll-up of skills is fixed one --member at a time",
    options: { "escalate-from": { type: "string" }, member: { type: "string" }, wait: { type: "boolean" } },
    arity: [1, 1],
    run: (ctx, args) => {
      const escalateFrom = str(args, "escalate-from") === undefined ? undefined : parseId(str(args, "escalate-from"), "--escalate-from");
      const wait = args.values.wait === true;
      // Without --wait the generation outlives this command, so only a running core can hold it.
      return withCore(ctx, wait ? "any" : "running", async ({ client, via }) => {
        const tripup = await client.tripup(await resolveTripupKey(client, args.positionals[0]!));
        const started = await client.generateFix(tripup.key, escalateFrom, str(args, "member")).catch((error: unknown) => {
          throw ackHint(error, tripup.scope);
        });
        const model = `${started.provider}${started.model ? ` (${started.model})` : ""}`;
        if (!wait) {
          return {
            data: started,
            human: `Generating fix #${started.id} for "${tripup.title}" with ${model}.\nFollow it with: tripup fix show ${started.id}`,
          };
        }
        if (!args.json) ctx.io.stderr(`Generating fix #${started.id} with ${model}; this can take a few minutes…`);
        const fix = await waitForFix(client, started.id);
        if (fix.status === "failed") throw new CliError("provider_failed", `fix #${fix.id} failed: ${fix.error ?? "unknown error"} (raw output: tripup fix show ${fix.id} --json)`);
        return {
          data: fix,
          human: render.fixText(fix),
          notes: [via === "in_process" ? "No Tripup core was running: started one in this process until the fix was generated." : null],
        };
      });
    },
  },
  {
    path: ["fix", "show"],
    args: "<fix id>",
    summary: "Show a fix proposal: state, diffs, error",
    arity: [1, 1],
    run: (ctx, args) => {
      const id = parseId(args.positionals[0], "fix id");
      return withCore(ctx, "any", async ({ client, via }) => {
        const fix = await client.fix(id);
        return { data: fix, human: render.fixText(fix), notes: [viaNote(via)] };
      });
    },
  },
  {
    path: ["fix", "apply"],
    args: "<fix id>",
    summary: "Apply a ready fix after you confirm (interactive terminal only)",
    arity: [1, 1],
    run: (ctx, args) => applyOrRevert(ctx, args, "apply"),
  },
  {
    path: ["fix", "revert"],
    args: "<fix id>",
    summary: "Revert an applied fix after you confirm (interactive terminal only)",
    arity: [1, 1],
    run: (ctx, args) => applyOrRevert(ctx, args, "revert"),
  },
  {
    path: ["followups"],
    args: "[--scope global|<project>]",
    summary: "List applied fixes and whether they work",
    options: scopeOption,
    arity: [0, 0],
    run: (ctx, args) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const followups = await client.followups(await resolveScope(client, str(args, "scope")));
        return { data: followups, human: render.followupsText(followups, await labels(client)), notes: [viaNote(via)] };
      }),
  },
  {
    path: ["followup", "show"],
    args: "<fix id>",
    summary: "Show one follow-up: before and after sessions, verdict, next rung",
    arity: [1, 1],
    run: (ctx, args) => {
      const id = parseId(args.positionals[0], "fix id");
      return withCore(ctx, "any", async ({ client, via }) => {
        const followup = await client.followup(id);
        return { data: followup, human: render.followupText(followup, await labels(client)), notes: [viaNote(via)] };
      });
    },
  },
  {
    path: ["providers"],
    args: "",
    summary: "Show the fix and detect providers: installed, signed in, version",
    arity: [0, 0],
    run: (ctx) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const [providers, settings] = await Promise.all([client.providers(), client.settings()]);
        const role = (choice: Settings["fix"]) => `${choice.provider ?? "default"}${choice.model ? ` (${choice.model})` : ""}`;
        const human = [
          table(
            ["PROVIDER", "INSTALLED", "SIGNED IN", "VERSION", "LOCAL", "DETAIL"],
            providers.map((p) => [p.id, p.installed, p.signedIn, p.version, p.local, p.detail]),
          ),
          "",
          `fix: ${role(settings.fix)} · detect: ${role(settings.detect)} · effort ${settings.effort}`,
        ].join("\n");
        return { data: providers, human, notes: [viaNote(via)] };
      }),
  },
  {
    path: ["models"],
    args: "<provider>",
    summary: "List a provider's models (claude, codex, ollama)",
    arity: [1, 1],
    run: (ctx, args) => {
      const provider = ProviderId.safeParse(args.positionals[0]);
      if (!provider.success) throw usageError(`provider must be one of ${ProviderId.options.join(", ")}`);
      return withCore(ctx, "any", async ({ client, via }) => {
        const models = await client.models(provider.data);
        return {
          data: models,
          human: models.length === 0 ? "No models." : table(["MODEL", "LABEL", "DEFAULT"], models.map((m) => [m.id, m.label, m.isDefault])),
          notes: [viaNote(via)],
        };
      });
    },
  },
  {
    path: ["settings", "get"],
    groupDefault: true,
    args: "[<key>]",
    summary: "Show the settings, or one setting (see settings set)",
    arity: [0, 1],
    run: (ctx, args) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const settings = await client.settings();
        const flat = flattenSettings(settings);
        const key = args.positionals[0];
        if (key === undefined) return { data: settings, human: Object.keys(flat).map((k) => `${k} = ${settingText(flat, k)}`).join("\n"), notes: [viaNote(via)] };
        if (!(key in flat)) throw usageError(`unknown setting ${key}: use one of ${Object.keys(flat).join(", ")}`);
        return { data: { key, value: flat[key] ?? null }, human: settingText(flat, key), notes: [viaNote(via)] };
      }),
  },
  {
    path: ["settings", "set"],
    args: "<key> <value>",
    summary: "Change a setting (provider and model per role, effort, follow-up window, sources)",
    arity: [2, 2],
    run: (ctx, args) =>
      withCore(ctx, "any", async ({ client, via }) => {
        const [key, value] = args.positionals as [string, string];
        const settings = await client.updateSettings(settingsPatch(await client.settings(), key, value));
        return { data: settings, human: `${key} = ${flattenSettings(settings)[key] ?? "default"}`, notes: [viaNote(via, "changed")] };
      }),
  },
  {
    path: ["ack"],
    args: "<detect|fix> <scope> [--tripup <key>] [--member <skill dir>]",
    summary: "Show the exact prompt a provider will get for a scope, and acknowledge sending it",
    options: { tripup: { type: "string" }, member: { type: "string" } },
    arity: [2, 2],
    run: (ctx, args) => {
      const role = ProviderRole.safeParse(args.positionals[0]);
      if (!role.success) throw usageError("role must be detect or fix");
      // Refuse before reaching the core: only a person at a terminal acknowledges.
      requireTerminal(ctx, args, "ack");
      return withCore(ctx, "any", async ({ client }) => {
        const scope = (await resolveScope(client, args.positionals[1]))!;
        const preview =
          role.data === "detect"
            ? await client.detectPrompt(scope)
            : await sampleFixPrompt(client, scope, str(args, "tripup"), str(args, "member"));
        if (!preview.provider) throw new CliError("conflict", `no ${role.data} provider is set or signed in (see tripup providers)`);
        const header = `${role.data} prompt for ${scope} → ${preview.provider}${preview.model ? ` (${preview.model})` : ""}${preview.local ? ", runs on this Mac" : ", sent to the provider's servers"}`;
        if (preview.acknowledged) return { data: preview, human: `${header}\nAlready acknowledged${preview.local ? " (local providers need none)" : ""}.` };
        await confirmAtTerminal(
          ctx,
          args,
          "ack",
          `Send ${role.data} prompts like this for ${scope} to ${preview.provider}?`,
          () => `${header}\n${"─".repeat(60)}\n${preview.prompt}\n${"─".repeat(60)}`,
        );
        // Bound to what was shown: refused if the provider or prompt shape changed since.
        const ack = await client.acknowledge(role.data, scope, { provider: preview.provider, shape: preview.shape });
        return { data: ack, human: `Acknowledged: ${role.data} prompts for ${scope} may go to ${ack.provider}.` };
      });
    },
  },
  {
    path: ["serve"],
    args: "",
    summary: "Run the core in the foreground: scan, watch the logs, serve the API (Ctrl-C stops)",
    arity: [0, 0],
    run: (ctx, args) => serve(ctx, args),
  },
  {
    path: ["mcp"],
    args: "",
    summary: "Serve trip-ups, usage, follow-ups, and fix proposals to agents over MCP (stdio); never applies",
    arity: [0, 0],
    run: async (ctx) => {
      await runMcpServer(ctx);
      return null;
    },
  },
];

async function applyOrRevert(ctx: Context, args: Args, action: "apply" | "revert"): Promise<Outcome> {
  const id = parseId(args.positionals[0], "fix id");
  // Refuse before reaching the core: no TTY, no change, whatever the proposal's state.
  requireTerminal(ctx, args, `fix ${action}`);
  return withCore(ctx, "any", async ({ client, via }) => {
    const fix = await client.fix(id);
    const files = `${fix.changes.length} file${fix.changes.length === 1 ? "" : "s"}`;
    await confirmAtTerminal(ctx, args, `fix ${action}`, `${action === "apply" ? "Apply" : "Revert"} fix #${id} (${files})?`, () => render.fixText(fix));
    const done = action === "apply" ? await client.applyFix(id) : await client.revertFix(id);
    const human =
      action === "apply"
        ? `Applied fix #${id} to ${files} (previous content backed up in the data dir). Follow it with: tripup followup show ${id}`
        : `Reverted fix #${id}: ${files} restored.`;
    return { data: done, human, notes: [viaNote(via, "wrote through")] };
  });
}

/**
 * The fix prompt is per trip-up (and per member for a roll-up fixed one skill at a time): `ack fix
 * <scope>` previews the given trip-up or the scope's first fixable one, and for a roll-up the given
 * member or the first that can be fixed on its own.
 */
async function sampleFixPrompt(client: ApiClient, scope: string, key: string | undefined, member: string | undefined): Promise<PromptPreview> {
  let tripup;
  if (key) {
    const resolved = await resolveTripupKey(client, key);
    tripup = await client.tripup(resolved);
    if (scopeKey(tripup.scope) !== scope) throw usageError(`trip-up ${shortKey(resolved)} is in ${scopeKey(tripup.scope)}, not ${scope}`);
  } else {
    const first = (await client.tripups(scope)).find((t) => t.applicable);
    if (!first) throw new CliError("not_found", `no fixable trip-up in ${scope} to preview a fix prompt with`);
    tripup = await client.tripup(first.key);
  }
  if (!tripup.applicable) throw new CliError("conflict", `trip-up ${shortKey(tripup.key)} has nothing to fix${tripup.noFixReason === "manual_only" ? ": every skill in it is manual-only" : ""}`);
  if (member !== undefined || !tripup.fixPerMember) return client.fixPrompt(tripup.key, undefined, member);
  // Manual-only members have no fix: never the default.
  for (const candidate of fixableMembers(tripup)) {
    try {
      return await client.fixPrompt(tripup.key, undefined, candidate);
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "bad_request")) throw error;
    }
  }
  throw new CliError("not_found", `no member of trip-up ${shortKey(tripup.key)} can be fixed on its own`);
}

async function serve(ctx: Context, args: Args): Promise<null> {
  const conflict = (pid: number, port: number) => new CliError("conflict", `a Tripup core is already running for ${ctx.dataDir} (pid ${pid}, port ${port})`);
  const running = connectToCore(ctx.dataDir);
  if (running) throw conflict(running.info.pid, running.info.port);
  let acquired;
  try {
    // Waits out another command's in-process core.
    acquired = await acquireCore(
      { home: ctx.home, dataDir: ctx.dataDir },
      coreOptionsFor(ctx, {
        onEvent: (event) => {
          if (args.json) return;
          if (event.type === "sweep_done") ctx.io.stdout(`${new Date().toLocaleTimeString()} scan: ${render.sweepSummary(event.stats)}`);
          if (event.type === "sweep_failed") ctx.io.stderr(`${new Date().toLocaleTimeString()} scan failed: ${event.message}`);
        },
      }),
      { waitMs: ctx.lockWaitMs ?? LOCK_WAIT_MS },
    );
  } catch (error) {
    if (error instanceof CoreLockedError) throw new CliError("conflict", error.message);
    throw error;
  }
  if (acquired.kind === "attached") throw conflict(acquired.info.pid, acquired.info.port);
  const core: Core = acquired.core;
  const { token: _token, ...info } = core.info;
  if (args.json) ctx.io.stdout(JSON.stringify({ schemaVersion: 1, ok: true, data: { ...info, url: core.url } }, null, 2));
  else ctx.io.stdout(`Tripup core ${info.version} serving ${core.url} (pid ${info.pid}) for ${tildify(info.dataDir)}. Scanning; Ctrl-C stops.`);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  if (!args.json) ctx.io.stderr("Stopping…");
  await core.close();
  return null;
}

type Flat = Record<string, string | number | boolean | null>;

/** A setting for people: a role with no provider says what that means. */
function settingText(flat: Flat, key: string): string {
  const value = flat[key];
  if (value !== null && value !== undefined) return String(value);
  if (key === "detect.provider") return "none (repeated corrections off: no local model)";
  if (key === "fix.provider") return "none (no signed-in claude or codex CLI)";
  return "default";
}

function flattenSettings(settings: Settings): Flat {
  const flat: Flat = {
    "fix.provider": settings.fix.provider,
    "fix.model": settings.fix.model,
    "detect.provider": settings.detect.provider,
    "detect.model": settings.detect.model,
    effort: settings.effort,
    followupWindowDays: settings.followupWindowDays,
  };
  for (const [agent, on] of Object.entries(settings.sources)) flat[`sources.${agent}`] = on;
  return flat;
}

function settingKeys(): string[] {
  return ["fix.provider", "fix.model", "detect.provider", "detect.model", "effort", "followupWindowDays", "sources.<agent>"];
}

/** A settings patch from `settings set <key> <value>`; the core validates the values. */
export function settingsPatch(current: Settings, key: string, value: string): SettingsPatch {
  const nullable = (text: string) => (/^(none|null|default)$/i.test(text) ? null : text);
  const role = /^(fix|detect)\.(provider|model)$/.exec(key);
  if (role) {
    const name = role[1] as "fix" | "detect";
    const field = role[2] as "provider" | "model";
    const v = nullable(value);
    if (field === "provider" && v !== null && !ProviderId.safeParse(v).success) throw usageError(`provider must be ${ProviderId.options.join(", ")}, or none`);
    // A new provider starts on its default model.
    const choice = field === "provider" ? { provider: v as ProviderId | null, model: null } : { ...current[name], model: v };
    return { [name]: choice };
  }
  if (key === "effort") return { effort: value as Settings["effort"] };
  if (key === "followupWindowDays") {
    const days = Number(value);
    if (!Number.isInteger(days) || days <= 0) throw usageError("followupWindowDays must be a positive integer");
    return { followupWindowDays: days };
  }
  const source = /^sources\.(\w+)$/.exec(key);
  if (source) {
    const on = /^(on|true|yes|1)$/i.test(value) ? true : /^(off|false|no|0)$/i.test(value) ? false : null;
    if (on === null) throw usageError("sources.<agent> takes on or off");
    return { sources: { [source[1]!]: on } } as SettingsPatch;
  }
  throw usageError(`unknown setting ${key}: use one of ${settingKeys().join(", ")}`);
}
