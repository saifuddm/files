import type { UserMessageFilterReason } from "@tripup/contracts";

/**
 * Content rules shared by every adapter for user-role text (docs/ARCHITECTURE.md, User messages).
 * Adapters apply their structural rules (meta flags, subagent transcripts) first.
 */

const T3_ENVELOPES = [
  "[T3 Code:",
  "Delegated task ",
  "You are in a side chat beside the main thread",
  "Update on pull request #",
  "Context handoff (",
];

const CITATIONS = /<assistant_citations>([\s\S]*?)<\/assistant_citations>/g;
const QUOTE_MARKER = /\[assistant-quote-\d+\][ \t]*/g;

/**
 * The part of a user message the user typed. T3 Code appends quoted assistant text as an
 * `<assistant_citations>` JSON block and marks the quotes inline with `[assistant-quote-N]`; the
 * quoted text is the assistant's, the citation's `comment` is the user's.
 */
export function userTypedText(text: string): string {
  if (!text.includes("<assistant_citations>")) return text;
  const comments: string[] = [];
  for (const match of text.matchAll(CITATIONS)) {
    const body = match[1]!;
    const json = body.slice(body.indexOf("["), body.lastIndexOf("]") + 1);
    try {
      for (const entry of JSON.parse(json) as Array<{ citation?: { comment?: unknown } }>) {
        const comment = entry.citation?.comment;
        if (typeof comment === "string" && comment.trim()) comments.push(comment.trim());
      }
    } catch {
      // Not the JSON T3 writes: keep none of it.
    }
  }
  const typed = text.replace(CITATIONS, "").replace(QUOTE_MARKER, "").trim();
  return [typed, ...comments].filter(Boolean).join("\n\n");
}

export function classifyUserText(text: string): UserMessageFilterReason | null {
  const t = text.trimStart();
  if (t.startsWith("<command-name>") || t.startsWith("<command-message>")) return "slash_command";
  if (t.startsWith("<local-command-") || t.startsWith("<bash-input>") || t.startsWith("<bash-stdout>") || t.startsWith("<bash-stderr>")) {
    return "local_command";
  }
  if (t.startsWith("<task-notification>") || t.startsWith("[Request interrupted")) return "system";
  if (T3_ENVELOPES.some((prefix) => t.startsWith(prefix))) return "t3_injected";
  return null;
}

/** Built-in slash commands; every other `<command-name>` is a skill or plugin command. */
const BUILTIN_COMMANDS = new Set([
  "add-dir", "agents", "bug", "clear", "compact", "config", "context", "cost", "doctor", "exit", "export",
  "help", "hooks", "ide", "init", "install-github-app", "login", "logout", "mcp", "memory", "model",
  "output-style", "permissions", "plugin", "plugins", "pr-comments", "release-notes", "resume", "review",
  "rewind", "security-review", "status", "statusline", "terminal-setup", "todos", "upgrade", "usage", "vim",
  "fast", "effort", "skills", "btw", "loop", "remote-control",
]);

/** The skill named by a `<command-name>/x</command-name>` slash command, or null for built-ins. */
export function slashCommandSkill(text: string): string | null {
  const match = /<command-name>\/?([^<\s]+)<\/command-name>/.exec(text);
  if (!match) return null;
  const name = match[1]!;
  return BUILTIN_COMMANDS.has(name) ? null : name;
}
