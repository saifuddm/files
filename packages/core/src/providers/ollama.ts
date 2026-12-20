import type { ModelInfo, ProviderStatus } from "@tripup/contracts";
import { ProviderError, STATUS_TIMEOUT_MS, type GenerateReply, type GenerateRequest, type Provider, type ProviderEnv } from "./provider.ts";

/** Ollama's OpenAI-compatible API on localhost: prompts never leave this Mac. */

/** The chat completion request body for one generation. */
export function ollamaRequestBody(request: Pick<GenerateRequest, "prompt" | "jsonSchema" | "model">) {
  return {
    model: request.model,
    stream: false,
    messages: [{ role: "user", content: request.prompt }],
    response_format: { type: "json_schema", json_schema: { name: "tripup_reply", strict: true, schema: request.jsonSchema } },
  };
}

export function ollamaProvider(env: ProviderEnv, fetchImpl: typeof fetch = fetch): Provider {
  const get = async (path: string) => {
    const response = await fetchImpl(new URL(path, env.ollamaUrl), { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  };
  const models = async (): Promise<ModelInfo[]> => {
    try {
      const data = (await get("/v1/models")).data as Array<{ id: string }> | undefined;
      return (data ?? []).map((model, i) => ({ id: model.id, label: model.id, isDefault: i === 0 }));
    } catch {
      return [];
    }
  };
  return {
    id: "ollama",
    local: true,
    async status(): Promise<ProviderStatus> {
      try {
        const version = await get("/api/version");
        return { id: "ollama", installed: true, signedIn: true, version: typeof version.version === "string" ? version.version : null, local: true, detail: null };
      } catch (error) {
        return { id: "ollama", installed: false, signedIn: false, version: null, local: true, detail: `Ollama is not running on ${env.ollamaUrl} (${(error as Error).message})` };
      }
    },
    models,
    async defaultModel() {
      return (await models())[0]?.id ?? null;
    },
    async generate(request: GenerateRequest): Promise<GenerateReply> {
      let raw = "";
      try {
        const response = await fetchImpl(new URL("/v1/chat/completions", env.ollamaUrl), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(ollamaRequestBody(request)),
          signal: AbortSignal.timeout(request.timeoutMs),
        });
        raw = await response.text();
        if (!response.ok) throw new ProviderError(`Ollama returned HTTP ${response.status}`, raw);
        const content = (JSON.parse(raw) as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message?.content;
        if (typeof content !== "string" || !content.trim()) throw new ProviderError("Ollama returned no message", raw);
        return { json: content, raw };
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        throw new ProviderError(`Ollama request failed: ${(error as Error).message}`, raw || null);
      }
    },
  };
}
