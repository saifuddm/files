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
