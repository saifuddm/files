import { z } from "zod";

export const Project = z.object({
  id: z.number().int(),
  /** Realpath of the main working tree. */
  root: z.string(),
  name: z.string(),
  remoteUrl: z.string().nullable(),
});
export type Project = z.infer<typeof Project>;

export const Scope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("global") }),
  z.object({ kind: z.literal("project"), projectId: z.number().int() }),
]);
export type Scope = z.infer<typeof Scope>;

/** `global` or `project:<id>`: the scope's form in URLs, query strings, and CLI flags. */
export const scopeKey = (scope: Scope): string => (scope.kind === "global" ? "global" : `project:${scope.projectId}`);

export function parseScopeKey(key: string): Scope | null {
  if (key === "global") return { kind: "global" };
  const match = /^project:(\d+)$/.exec(key);
  return match ? { kind: "project", projectId: Number(match[1]) } : null;
}

export const ScopeSummary = z.object({
  scope: Scope,
  key: z.string(),
  /** "Global skills" or the project's name. */
  label: z.string(),
  /** The project's main working tree; null for global. */
  root: z.string().nullable(),
  sessions: z.number().int(),
  tripups: z.number().int(),
  documents: z.number().int(),
});
export type ScopeSummary = z.infer<typeof ScopeSummary>;
