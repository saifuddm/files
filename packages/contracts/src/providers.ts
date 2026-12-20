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
  /** Can run on this Mac (Ollama); whether a model does is ModelInfo.local. */
  local: z.boolean(),
  /** Why it is unavailable, when it is. */
  detail: z.string().nullable(),
});
export type ProviderStatus = z.infer<typeof ProviderStatus>;

export const ModelInfo = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean(),
  /** Verified to run on this Mac, so prompts never leave it (an Ollama model that is not a cloud model). */
  local: z.boolean(),
});
export type ModelInfo = z.infer<typeof ModelInfo>;
