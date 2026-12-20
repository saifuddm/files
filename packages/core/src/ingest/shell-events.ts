import type { ShellParse } from "../shell/parse.ts";
import type { AdapterEnv, EventDraft } from "./adapter.ts";

/** Maximum command text stored on an exec event. */
const MAX_COMMAND = 4000;

/** One `exec` event plus the shell parser's reads and searches, all sharing the call's ID. */
export function shellEvents(
  parse: ShellParse,
  command: string,
  cwd: string | null,
  common: { ts: string; tool: string | null; callId: string | null; dedupeKey: null },
  env: AdapterEnv,
): EventDraft[] {
  return [
    { kind: "exec", ...common, command: command.slice(0, MAX_COMMAND), cwd, parsed: parse.parsed },
    ...parse.reads.map((read): EventDraft => ({ ...common, ...read, path: env.realpath(read.path) })),
    ...parse.searches.map((search): EventDraft => ({ ...common, ...search, path: env.realpath(search.path) })),
  ];
}
