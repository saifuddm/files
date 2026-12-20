import { z } from "zod";
import type { ProviderId } from "@tripup/contracts";
import { claudeProvider } from "./claude.ts";
import { codexProvider } from "./codex.ts";
import { ollamaProvider } from "./ollama.ts";
import { ProviderError, type GenerateRequest, type Provider, type ProviderEnv } from "./provider.ts";

export { ProviderError, type Provider, type ProviderEnv } from "./provider.ts";

export type Providers = Record<ProviderId, Provider>;

export const OLLAMA_URL = "http://localhost:11434";

export function createProviders(env: ProviderEnv): Providers {
  return { claude: claudeProvider(env), codex: codexProvider(env), ollama: ollamaProvider(env) };
}

export const GENERATE_TIMEOUT_MS = { detect: 120_000, fix: 300_000 } as const;

/**
 * One structured generation with one retry: a timeout, a CLI failure, or a reply that does not match
 * the schema is tried again once. Throws ProviderError with the last raw output.
 */
export async function generateJson<T>(
  provider: Provider,
  request: Omit<GenerateRequest, "jsonSchema" | "timeoutMs"> & { schema: z.ZodType<T>; timeoutMs?: number },
): Promise<{ value: T; raw: string }> {
  const { schema, ...rest } = request;
  // No `$schema`: Claude's validator does not know draft 2020-12, and the others ignore it.
  const { $schema: _, ...jsonSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
  let last: ProviderError | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    // A cancelled call (the core is stopping) is not retried.
    if (request.signal?.aborted) throw last ?? new ProviderError(`${provider.id} call cancelled: the core is stopping`, null);
    try {
      const reply = await provider.generate({ ...rest, jsonSchema, timeoutMs: request.timeoutMs ?? GENERATE_TIMEOUT_MS[request.role] });
      let json: unknown;
      try {
        json = JSON.parse(reply.json);
      } catch {
        throw new ProviderError(`${provider.id} replied with text that is not JSON`, reply.raw);
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) throw new ProviderError(`${provider.id} reply does not match the schema: ${z.prettifyError(parsed.error).slice(0, 500)}`, reply.raw);
      return { value: parsed.data, raw: reply.raw };
    } catch (error) {
      last = error instanceof ProviderError ? error : new ProviderError((error as Error).message, null);
    }
  }
  throw last!;
}
