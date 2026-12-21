import { z } from "zod";
import { API, CoreEvent, envelope, EVENTS_PATH, type ApiName, type ErrorCode } from "./api.ts";
import type { FileKind } from "./catalog.ts";
import type { ProviderId, ProviderRole } from "./providers.ts";
import type { SettingsPatch } from "./settings.ts";

/**
 * A typed client for the core's HTTP API, for the CLI, the MCP server, and the UI. It runs anywhere
 * `fetch` does (Node, Electron, the browser); reading `core.json` to find the core is in
 * `@tripup/core` (`connectToCore`).
 */

export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  constructor(code: ErrorCode, message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

export interface ApiClientOptions {
  /** `http://127.0.0.1:<port>` */
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
}

type Response<N extends ApiName> = z.infer<(typeof API)[N]["response"]>;

interface CallInput {
  params?: Record<string, string | number>;
  query?: Record<string, string | number | null | undefined>;
  body?: unknown;
}

export type ApiClient = ReturnType<typeof createApiClient>;

export function createApiClient(options: ApiClientOptions) {
  const doFetch = options.fetch ?? fetch;
  const headers = { authorization: `Bearer ${options.token}` };

  async function call<N extends ApiName>(name: N, input: CallInput = {}): Promise<Response<N>> {
    const route = API[name];
    let path: string = route.path;
    for (const [key, value] of Object.entries(input.params ?? {})) path = path.replace(`:${key}`, encodeURIComponent(String(value)));
    const url = new URL(path, options.baseUrl);
    for (const [key, value] of Object.entries(input.query ?? {})) if (value !== null && value !== undefined) url.searchParams.set(key, String(value));
    let response: globalThis.Response;
    try {
      response = await doFetch(url, {
        method: route.method,
        headers: input.body === undefined ? headers : { ...headers, "content-type": "application/json" },
        body: input.body === undefined ? undefined : JSON.stringify(input.body),
      });
    } catch (error) {
      throw new ApiError("core_unavailable", `cannot reach the Tripup core: ${(error as Error).message}`, 0);
    }
    const parsed = envelope(route.response as z.ZodType).safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new ApiError("internal", `unexpected response from ${route.method} ${path} (HTTP ${response.status})`, response.status);
    if (!parsed.data.ok) throw new ApiError(parsed.data.error.code, parsed.data.error.message, response.status);
    return parsed.data.data as Response<N>;
  }

  /**
   * Follows `/v1/events` until `signal` aborts; resolves when the stream ends. The stream is read with
   * fetch and the Authorization header (the core accepts no `?token=`), so it works in the browser
   * where `EventSource` cannot send headers. `onOpen` runs once the stream is subscribed: the core
   * replays nothing, so a caller resyncs its state then (anything after it arrives as events).
   */
  async function events(onEvent: (event: CoreEvent) => void, signal?: AbortSignal, onOpen?: () => void): Promise<void> {
    const response = await doFetch(new URL(EVENTS_PATH, options.baseUrl), { headers, signal: signal ?? null });
    if (!response.ok || !response.body) throw new ApiError("core_unavailable", `event stream failed (HTTP ${response.status})`, response.status);
    onOpen?.();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = message
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (!data) continue;
          const event = CoreEvent.safeParse(JSON.parse(data));
          if (event.success) onEvent(event.data);
        }
      }
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }

  return {
    call,
    events,
    status: () => call("status"),
    scan: () => call("scan"),
    scopes: () => call("scopes"),
    tripups: (scope?: string) => call("tripups", { query: { scope } }),
    tripup: (key: string) => call("tripup", { params: { key } }),
    usage: (scope?: string) => call("usage", { query: { scope } }),
    files: (scope: string, kind?: FileKind, q?: string) => call("files", { query: { scope, kind, q } }),
    fixPrompt: (key: string, escalateFrom?: number, member?: string) => call("fixPrompt", { params: { key }, query: { escalateFrom, member } }),
    detectPrompt: (scope: string) => call("detectPrompt", { query: { scope } }),
    detectStatus: () => call("detectStatus"),
    /**
     * Acknowledges the prompt last shown for this role and scope. Pass the preview (or its provider
     * and shape) so the core refuses if the provider or prompt changed since it was shown.
     */
    acknowledge: (role: ProviderRole, scope: string, seen?: { provider: ProviderId | null; shape: string }) =>
      call("acknowledge", { body: { role, scope, ...(seen ? { provider: seen.provider, shape: seen.shape } : {}) } }),
    generateFix: (key: string, escalateFrom?: number, member?: string) =>
      call("generateFix", { params: { key }, body: { escalateFrom: escalateFrom ?? null, ...(member === undefined ? {} : { member }) } }),
    fixes: (tripup?: string) => call("fixes", { query: { tripup } }),
    fix: (id: number) => call("fix", { params: { id } }),
    applyFix: (id: number) => call("applyFix", { params: { id } }),
    revertFix: (id: number) => call("revertFix", { params: { id } }),
    followups: (scope?: string) => call("followups", { query: { scope } }),
    followup: (id: number) => call("followup", { params: { id } }),
    providers: () => call("providers"),
    models: (id: string) => call("models", { params: { id } }),
    settings: () => call("settings"),
    updateSettings: (patch: SettingsPatch) => call("updateSettings", { body: patch }),
  };
}
