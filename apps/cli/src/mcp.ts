import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { DetectorName, FileKind, unusedSkillGroups, type ApiClient } from "@tripup/contracts";
import { CORE_VERSION } from "@tripup/core";
import { withCore } from "./connection.ts";
import { CliError, errorOf, type Context } from "./context.ts";
import { ackHint, resolveScope, resolveTripupKey, waitForFix } from "./operations.ts";

/**
 * `tripup mcp`: Tripup's read side and fix generation for agents, over stdio. Applying and
 * reverting stay human actions (the app, or `tripup fix apply` at a terminal); no tool writes a
 * file outside Tripup's data dir. Each call uses the running core, or a core started in this
 * process for that call.
 */

const SCOPE_TEXT =
  "Scope: `global` (user-level skills and instructions), `project:<id>`, a project name, or an absolute path inside a project. Omit for every scope. See list_scopes.";
const scope = z.string().optional().describe(SCOPE_TEXT);
const limit = (fallback: number) => z.number().int().positive().max(500).optional().describe(`At most this many items (default ${fallback}), in the core's order.`);
const READ = { readOnlyHint: true, openWorldHint: false } as const;

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

export function createMcpServer(ctx: Context): McpServer {
  const server = new McpServer(
    { name: "tripup", version: CORE_VERSION },
    {
      instructions:
        "Tripup reads this Mac's Claude Code, Codex, and Antigravity session logs and finds trip-ups: files agents keep stumbling over. Any file in a repository can be one (code, tests, docs, config, instructions, skills): when the user corrected an agent, Tripup traces the mistake to the file the agent read that misled it (misled_by_file). It also finds reads past the end of a document, missing skill files, re-read loops, unused skills, and repeated corrections no file explains. Use list_scopes and list_tripups to find them, get_tripup for evidence and the corrections that blamed a file, file_usage to see which files agents read and edit in a project, skill_usage for skills and instruction documents, and list_followups to see whether applied fixes work. propose_fix only drafts a fix; a person reviews and applies it.",
    },
  );

  const call = async (fn: (client: ApiClient) => Promise<unknown>): Promise<ToolResult> => {
    try {
      const data = await withCore(ctx, "any", ({ client }) => fn(client));
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    } catch (error) {
      const { code, message } = errorOf(error);
      return { isError: true, content: [{ type: "text", text: `${code}: ${message}` }] };
    }
  };

  server.registerTool(
    "list_scopes",
    {
      title: "List scopes",
      description:
        "List Tripup's scopes: `global` (skills and instruction files in the user's home, shared by every project) and one per git project (worktrees map to their main repository), with session, trip-up, and document counts. Use the `key` field as the scope argument of the other tools.",
      inputSchema: {},
      annotations: READ,
    },
    () => call((client) => client.scopes()),
  );

  server.registerTool(
    "list_tripups",
    {
      title: "List trip-ups",
      description:
        "List trip-ups, most affected sessions first. A trip-up groups findings of one detector about one subject in one scope: read_past_end (agents read past the end of a document), missing_file (a skill points at a file that does not exist), reread_loop (the same range read 3+ times in a row), unused_skill (installed but never used), repeated_correction (the user corrected agents with the same rule in 2+ sessions). Each has a `key` for get_tripup and propose_fix, session and finding counts, first and last seen, agents, whether a fix can be applied (`applicable`), and if not, why (`noFixReason`: read_only for plugin, synced, or read-only documents; manual_only for a roll-up of skills that are all manual-only).",
      inputSchema: { scope, detector: DetectorName.optional().describe("Only this detector."), limit: limit(50) },
      annotations: READ,
    },
    ({ scope, detector, limit }) =>
      call(async (client) => {
        const all = (await client.tripups(await resolveScope(client, scope))).filter((t) => !detector || t.detector === detector);
        return { total: all.length, tripups: all.slice(0, limit ?? 50) };
      }),
  );

  server.registerTool(
    "get_tripup",
    {
      title: "Get a trip-up",
      description:
        "Get one trip-up in detail: what the detector saw in plain words, up to 10 pieces of evidence (the agent's action and what the tool result showed), the per-project breakdown for global trip-ups, missing paths or unused skills (members), and for repeated corrections the loaded documents that already state the rule. For a roll-up of unused skills, memberGroups splits the members into skills agents can load but didn't (fixable one at a time with propose_fix and member) and manual-only skills (disable-model-invocation: true), which agents never load and which have no fix.",
      inputSchema: { key: z.string().min(4).describe("The trip-up key from list_tripups (or a unique prefix of at least 4 characters).") },
      annotations: READ,
    },
    ({ key }) =>
      call(async (client) => {
        const detail = await client.tripup(await resolveTripupKey(client, key));
        const memberGroups = unusedSkillGroups(detail);
        return memberGroups.length > 0 ? { ...detail, memberGroups } : detail;
      }),
  );

  server.registerTool(
    "file_usage",
    {
      title: "File usage",
      description:
        "Every file agents read or edited in one project (code, tests, docs, config, instructions, skills): touches (one per tool call), reads, edits, sessions, last touched, touches by agent, the file's kind, and how many user corrections blamed it, with the misled_by_file trip-up key when there is one. Blamed files first, then most touched. Needs a project scope.",
      inputSchema: {
        scope: z.string().describe("A project: its `key` from list_scopes (project:<id>), id, name, or a path inside it."),
        kind: FileKind.optional().describe("Only files of this kind."),
        limit: limit(100),
      },
      annotations: READ,
    },
    ({ scope, kind, limit }) =>
      call(async (client) => {
        const resolved = await resolveScope(client, scope);
        if (!resolved?.startsWith("project:")) throw new CliError("bad_request", "file_usage needs a project scope");
        const { files, total } = await client.files(resolved, kind);
        return { total, files: files.slice(0, limit ?? 100) };
      }),
  );

  server.registerTool(
    "skill_usage",
    {
      title: "Skill and doc usage",
      description:
        "How agents use each skill and instruction document: touches (loads, reads, searches, commands naming the file), reads, sessions, last touched, touches by agent (claude, codex, antigravity), and reads per Markdown section. Sorted by the core; low or zero touches mark documents agents never reach.",
      inputSchema: { scope, limit: limit(50) },
      annotations: READ,
    },
    ({ scope, limit }) =>
      call(async (client) => {
        const all = await client.usage(await resolveScope(client, scope));
        return { total: all.length, documents: all.slice(0, limit ?? 50) };
      }),
  );

  server.registerTool(
    "list_followups",
    {
      title: "List follow-ups",
      description:
        "Applied fixes and whether they work, judged on sessions that ran after the fix: verdict working, failing, watching, inconclusive, no_baseline (too few sessions before), or not_merged (no session had the fixed file yet); trip rates before and after; and for failing fixes the next, stronger kind of fix to try.",
      inputSchema: { scope },
      annotations: READ,
    },
    ({ scope }) => call(async (client) => client.followups(await resolveScope(client, scope))),
  );

  server.registerTool(
    "get_fix",
    {
      title: "Get a fix proposal",
      description:
        "Get one fix proposal by id: status (generating, ready, failed, applied, reverted), kind, summary, rationale, a unified diff per file, whether it can be applied, and the error and raw provider output when it failed.",
      inputSchema: { id: z.number().int().positive().describe("The fix proposal id.") },
      annotations: READ,
    },
    ({ id }) => call((client) => client.fix(id)),
  );

  server.registerTool(
    "propose_fix",
    {
      title: "Propose a fix",
      description:
        "Draft a fix for a trip-up with the user's configured fix provider (the signed-in claude or codex CLI, or Ollama) and wait for it (up to several minutes). This sends the trip-up's evidence and the target documents' content to that provider, so for a non-local provider a person must first review the prompt and acknowledge it in a terminal (`tripup ack fix <scope>`); until then this fails with ack_required. It NEVER applies the fix: it returns the proposal with its diffs, and a person applies it with `tripup fix apply <id>` in a terminal or in the app. Pass escalateFrom (a failed or failing proposal id) to ask for the next, stronger kind of fix.",
      inputSchema: {
        key: z.string().min(4).describe("The trip-up key from list_tripups (or a unique prefix of at least 4 characters)."),
        escalateFrom: z.number().int().positive().optional().describe("A previous proposal for this trip-up that did not work."),
        member: z
          .string()
          .optional()
          .describe("For a trip-up that rolls up several skills (fixPerMember in get_tripup): the one member (from its members) to fix. Required for those; omit otherwise."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ key, escalateFrom, member }) =>
      call(async (client) => {
        const tripup = await client.tripup(await resolveTripupKey(client, key));
        const started = await client.generateFix(tripup.key, escalateFrom, member).catch((error: unknown) => {
          throw ackHint(error, tripup.scope);
        });
        const fix = await waitForFix(client, started.id);
        if (fix.status === "failed") throw new CliError("provider_failed", `fix ${fix.id} failed: ${fix.error ?? "unknown error"}`);
        return fix;
      }),
  );

  return server;
}

/** Serves MCP on stdin/stdout until the client disconnects. */
export async function runMcpServer(ctx: Context): Promise<void> {
  const server = createMcpServer(ctx);
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => resolve();
    process.stdin.once("end", () => resolve());
  });
  await server.connect(new StdioServerTransport());
  await closed;
  await server.close();
}
