import { parseArgs } from "node:util";
import { CORE_VERSION } from "@tripup/core";
import { COMMANDS, type Command } from "./commands.ts";
import { errorEnvelope, errorOf, EXIT, exitCodeOf, okEnvelope, usageError, type Context } from "./context.ts";

/**
 * `tripup <command> [args] [--json]`: finds the command, parses its arguments, runs it, and prints
 * either human text or the versioned envelope. Returns the exit code (see EXIT).
 */

const BOOLEAN_FLAGS = new Set(["--json", "--help", "-h"]);

export async function run(argv: string[], ctx: Context): Promise<number> {
  const json = argv.includes("--json");
  const fail = (error: unknown): number => {
    const { code, message } = errorOf(error);
    if (json) ctx.io.stdout(JSON.stringify(errorEnvelope({ code, message }), null, 2));
    else ctx.io.stderr(`tripup: ${message}`);
    return exitCodeOf(code);
  };

  if (argv.includes("--version") || argv.includes("-V")) {
    ctx.io.stdout(json ? JSON.stringify(okEnvelope({ version: CORE_VERSION }), null, 2) : `tripup ${CORE_VERSION}`);
    return EXIT.ok;
  }
  const words = argv.filter((token) => !BOOLEAN_FLAGS.has(token));
  if (words.length === 0 || words[0] === "help") {
    const command = words.length > 1 ? findCommand(words.slice(1)) : null;
    ctx.io.stdout(command ? commandHelp(command.command) : topHelp());
    return words.length === 0 && !argv.some((t) => t === "--help" || t === "-h") ? EXIT.usage : EXIT.ok;
  }
  const found = findCommand(words) ?? groupDefault(words);
  if (!found) {
    const group = COMMANDS.filter((c) => c.path[0] === words[0] && c.path.length > 1);
    if (group.length > 0 && (argv.includes("--help") || argv.includes("-h"))) {
      ctx.io.stdout(group.map(commandHelp).join("\n\n"));
      return EXIT.ok;
    }
    const message = group.length > 0 ? `usage: ${group.map(usageLine).join(" | ")}` : `unknown command ${JSON.stringify(words[0])}; run tripup --help`;
    return fail(usageError(message));
  }
  const { command, rest } = found;
  if (argv.includes("--help") || argv.includes("-h")) {
    ctx.io.stdout(commandHelp(command));
    return EXIT.ok;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      options: { ...command.options, json: { type: "boolean" } },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    return fail(usageError(`${(error as Error).message}\nusage: ${usageLine(command)}`));
  }
  const [min, max] = command.arity;
  if (parsed.positionals.length < min || parsed.positionals.length > max) {
    return fail(usageError(`usage: ${usageLine(command)}`));
  }

  try {
    const outcome = await command.run(ctx, { values: parsed.values, positionals: parsed.positionals, json });
    if (!outcome) return EXIT.ok;
    if (json) ctx.io.stdout(JSON.stringify(okEnvelope(outcome.data), null, 2));
    else {
      for (const note of outcome.notes ?? []) if (note) ctx.io.stderr(note);
      ctx.io.stdout(outcome.human);
    }
    return EXIT.ok;
  } catch (error) {
    return fail(error);
  }
}

/** The command whose words prefix `words` (the longest), and the tokens after them. */
function findCommand(words: string[]): { command: Command; rest: string[] } | null {
  const matches = COMMANDS.filter((command) => command.path.every((word, i) => words[i] === word)).sort((a, b) => b.path.length - a.path.length);
  const command = matches[0];
  if (!command) return null;
  return { command, rest: words.slice(command.path.length) };
}

/** `tripup settings` alone: the group's default command, with no arguments. */
function groupDefault(words: string[]): { command: Command; rest: string[] } | null {
  if (words.length !== 1) return null;
  const command = COMMANDS.find((c) => c.groupDefault && c.path[0] === words[0]);
  return command ? { command, rest: [] } : null;
}

const usageLine = (command: Command) => `tripup ${command.path.join(" ")}${command.args ? ` ${command.args}` : ""} [--json]`;

function commandHelp(command: Command): string {
  return `${command.summary}.\n\nUsage: ${usageLine(command)}`;
}

function topHelp(): string {
  const width = Math.max(...COMMANDS.map((c) => `${c.path.join(" ")} ${c.args}`.trim().length));
  return [
    "Tripup: find where coding agents trip over your instructions and skills, fix it, and follow up.",
    "",
    "Usage: tripup <command> [args] [--json]",
    "",
    "Commands:",
    ...COMMANDS.map((c) => `  ${`${c.path.join(" ")} ${c.args}`.trim().padEnd(width)}  ${c.summary}`),
    "",
    "Every command takes --json and prints { schemaVersion: 1, ok, data | error }.",
    "Exit codes: 0 done, 1 refused or failed, 2 usage, 3 no core running (fix generate without --wait).",
    "Commands use the running core (the app or `tripup serve`); without one they start a core in this",
    "process for the command and say so. Data dir: $TRIPUP_DATA_DIR or ~/Library/Application Support/Tripup.",
  ].join("\n");
}
