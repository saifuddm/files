import { z } from "zod";
import { ProviderId } from "./providers.ts";
import { Agent } from "./sources.ts";

export const ProviderChoice = z.object({
  /** null: none (for `detect`, this disables repeated_correction). */
  provider: ProviderId.nullable(),
  /** null: the provider's default model. */
  model: z.string().nullable(),
});
export type ProviderChoice = z.infer<typeof ProviderChoice>;

export const Effort = z.enum(["low", "medium", "high"]);
export type Effort = z.infer<typeof Effort>;

/** Effective settings: stored values over defaults (docs/ARCHITECTURE.md, Providers). */
export const Settings = z.object({
  detect: ProviderChoice,
  fix: ProviderChoice,
  effort: Effort,
  followupWindowDays: z.number().int().positive(),
  sources: z.record(Agent, z.boolean()),
});
export type Settings = z.infer<typeof Settings>;

/** A settings change: any subset of the settings. */
export const SettingsPatch = Settings.partial().extend({ sources: z.partialRecord(Agent, z.boolean()).optional() });
export type SettingsPatch = z.infer<typeof SettingsPatch>;
