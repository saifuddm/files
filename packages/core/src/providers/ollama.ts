import type { ModelInfo, ProviderStatus } from "@tripup/contracts";
import { ProviderError, STATUS_TIMEOUT_MS, type GenerateReply, type GenerateRequest, type Provider, type ProviderEnv } from "./provider.ts";

/**
 * Ollama's API on localhost. Ollama also serves cloud models (`…-cloud` tags, models with a remote
 * host) through the same local API, and those send the prompt off this Mac: a model counts as local
 * only when `/api/tags` lists it as a downloaded model with no remote. Automatic `detect` selection
 * uses only verified local models; any other model needs the same acknowledgement as a cloud CLI.
 */

/** The chat completion request body for one generation. */
export function ollamaRequestBody(request: Pick<GenerateRequest, "prompt" | "jsonSchema" | "model">) {
  return {
    model: request.model,
    stream: false,
    messages: [{ role: "user", content: request.prompt }],
    response_format: { type: "json_schema", json_schema: { name: "tripup_reply", strict: true, schema: request.jsonSchema } },
  };
}

interface OllamaTag {
  name: string;
  size?: number;
  remote_model?: string;
  remote_host?: string;
}

/** Cloud stubs are a few hundred bytes; a downloaded model is megabytes at least. */
const MIN_LOCAL_BYTES = 1 << 20;

/** A tag from `/api/tags` that is a downloaded model running on this Mac. */
export function isLocalOllamaTag(tag: OllamaTag): boolean {
  if (tag.remote_model || tag.remote_host) return false;
  const version = tag.name.includes(":") ? tag.name.slice(tag.name.lastIndexOf(":") + 1) : "";
  if (/(^|-)cloud$/i.test(version) || /-cloud$/i.test(tag.name)) return false;
  return typeof tag.size === "number" && tag.size >= MIN_LOCAL_BYTES;
}

export function ollamaProvider(env: ProviderEnv, fetchImpl: typeof fetch = fetch): Provider {
  const get = async (path: string) => {
    const response = await fetchImpl(new URL(path, env.ollamaUrl), { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  };
  const tags = async (): Promise<OllamaTag[]> => {
    try {
      const models = (await get("/api/tags")).models;
      return Array.isArray(models) ? (models as OllamaTag[]).filter((tag) => typeof tag?.name === "string") : [];
    } catch {
      return [];
    }
  };
  const models = async (): Promise<ModelInfo[]> => {
    const listed = await tags();
    const firstLocal = listed.find(isLocalOllamaTag)?.name;
    return listed.map((tag) => ({ id: tag.name, label: tag.name, isDefault: tag.name === firstLocal, local: isLocalOllamaTag(tag) }));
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
    async isLocalModel(model) {
      const tag = (await tags()).find((t) => t.name === model || t.name === `${model}:latest`);
      return tag !== undefined && isLocalOllamaTag(tag);
    },
    /** Only a verified local model is ever chosen automatically. */
    async defaultModel() {
      return (await models()).find((model) => model.local)?.id ?? null;
    },
    async generate(request: GenerateRequest): Promise<GenerateReply> {
      let raw = "";
      try {
        const timeout = AbortSignal.timeout(request.timeoutMs);
        const response = await fetchImpl(new URL("/v1/chat/completions", env.ollamaUrl), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(ollamaRequestBody(request)),
          signal: request.signal ? AbortSignal.any([timeout, request.signal]) : timeout,
        });
        raw = await response.text();
        if (!response.ok) throw new ProviderError(`Ollama returned HTTP ${response.status}`, raw);
        const content = (JSON.parse(raw) as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message?.content;
        if (typeof content !== "string" || !content.trim()) throw new ProviderError("Ollama returned no message", raw);
        return { json: content, raw };
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        if (request.signal?.aborted) throw new ProviderError("Ollama call cancelled: the core is stopping", raw || null);
        throw new ProviderError(`Ollama request failed: ${(error as Error).message}`, raw || null);
      }
    },
  };
}
