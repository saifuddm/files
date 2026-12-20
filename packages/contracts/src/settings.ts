import { z } from "zod";
import { Agent } from "./sources.ts";

// Settings are read and written from phase 2 on; defaults are in docs/ARCHITECTURE.md (Providers).

export const ProviderId = z.enum(["claude", "codex", "ollama"]);
export type ProviderId = z.infer<typeof ProviderId>;

export const ProviderChoice = z.object({
  provider: ProviderId.nullable(),
  model: z.string().nullable(),
});

export const Settings = z.object({
  detect: ProviderChoice,
  fix: ProviderChoice,
  effort: z.enum(["low", "medium", "high"]),
  followupWindowDays: z.number().int().positive(),
  sources: z.record(Agent, z.boolean()),
});
export type Settings = z.infer<typeof Settings>;
