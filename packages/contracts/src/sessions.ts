import { z } from "zod";
import { Agent } from "./sources.ts";

/**
 * pending: not tried yet; resolved: has a project; unassigned: tried and failed, retried every sweep;
 * ignored: Tripup's own provider calls (cwd inside the provider run dir), stored without events.
 */
export const ProjectStatus = z.enum(["pending", "resolved", "unassigned", "ignored"]);
export type ProjectStatus = z.infer<typeof ProjectStatus>;

/** Which resolution rule found the project (docs/ARCHITECTURE.md, Projects and scopes). */
export const ProjectVia = z.enum(["git", "ancestor", "siblings", "remote"]);
export type ProjectVia = z.infer<typeof ProjectVia>;

export const Session = z.object({
  id: z.number().int(),
  agent: Agent,
  externalId: z.string(),
  cwd: z.string().nullable(),
  root: z.string().nullable(),
  projectId: z.number().int().nullable(),
  projectStatus: ProjectStatus,
  projectVia: ProjectVia.nullable(),
  gitRemote: z.string().nullable(),
  startedAt: z.string().nullable(),
  lastEventAt: z.string().nullable(),
});
export type Session = z.infer<typeof Session>;
