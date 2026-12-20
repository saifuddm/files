import { z } from "zod";

export const ProviderId = z.enum(["claude", "codex", "ollama"]);
export type ProviderId = z.infer<typeof ProviderId>;

/** `detect` classifies user corrections; `fix` writes fix proposals. Each has its own provider and model. */
export const ProviderRole = z.enum(["detect", "fix"]);
export type ProviderRole = z.infer<typeof ProviderRole>;

export const ProviderStatus = z.object({
  id: ProviderId,
  /** The CLI runs (or Ollama answers on localhost:11434). */
  installed: z.boolean(),
  /** Signed in to its account (always true for a running Ollama). */
  signedIn: z.boolean(),
  version: z.string().nullable(),
  /** Runs on this Mac: prompts never leave it. */
  local: z.boolean(),
  /** Why it is unavailable, when it is. */
  detail: z.string().nullable(),
});
export type ProviderStatus = z.infer<typeof ProviderStatus>;

export const ModelInfo = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;
