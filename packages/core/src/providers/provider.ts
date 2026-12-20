import type { Effort, ModelInfo, ProviderId, ProviderRole, ProviderStatus } from "@tripup/contracts";

/** One structured-output request (docs/ARCHITECTURE.md, Providers). */
export interface GenerateRequest {
  prompt: string;
  /** JSON Schema of the reply. */
  jsonSchema: Record<string, unknown>;
  model: string;
  effort: Effort;
  role: ProviderRole;
  timeoutMs: number;
  /** Aborting cancels the call (the core is stopping): the CLI's process group is killed. */
  signal?: AbortSignal;
}

export interface GenerateReply {
  /** The structured reply as JSON text, before validation. */
  json: string;
  /** Everything the provider printed, for the record. */
  raw: string;
}

export interface Provider {
  id: ProviderId;
  /** The provider can run on this Mac; whether a given model does is `isLocalModel`. */
  local: boolean;
  /** Prompts to this model stay on this Mac (verified, not assumed). */
  isLocalModel(model: string): Promise<boolean>;
  status(): Promise<ProviderStatus>;
  models(): Promise<ModelInfo[]>;
  /** The model a role uses when settings name none. */
  defaultModel(role: ProviderRole): Promise<string | null>;
  generate(request: GenerateRequest): Promise<GenerateReply>;
}

/** A failed generation; `raw` is what the provider printed, stored on the proposal or detection row. */
export class ProviderError extends Error {
  readonly raw: string | null;
  constructor(message: string, raw: string | null) {
    super(message);
    this.name = "ProviderError";
    this.raw = raw;
  }
}

/** Where provider CLIs run and what they may read. */
export interface ProviderEnv {
  home: string;
  /** The fixed working directory for CLI calls (`<dataDir>/provider-run`). */
  runDir: string;
  ollamaUrl: string;
  env?: NodeJS.ProcessEnv;
}

export const STATUS_TIMEOUT_MS = 20_000;

/** The first line that looks like a version number. */
export function versionOf(text: string): string | null {
  return /\d+\.\d+(?:\.\d+)?/.exec(text)?.[0] ?? null;
}
