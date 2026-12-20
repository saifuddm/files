import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { API, ENVELOPE_SCHEMA_VERSION, EVENTS_PATH, type ApiName, type CoreEvent, type ErrorCode } from "@tripup/contracts";
import { CoreError } from "../errors.ts";

/**
 * The core's HTTP server (docs/ARCHITECTURE.md, API): JSON endpoints from the contracts' `API` table
 * in the versioned envelope, bearer-token auth on every request, and an SSE stream of changes on
 * `/v1/events`. Bound to 127.0.0.1 only.
 */

export interface RequestInput {
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
}

export type Handlers = { [N in ApiName]: (input: RequestInput) => unknown | Promise<unknown> };

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  not_found: 404,
  conflict: 409,
  ack_required: 428,
  core_unavailable: 503,
  provider_failed: 502,
  internal: 500,
};
const MAX_BODY = 1 << 20;
const HEARTBEAT_MS = 25_000;

const routes = (Object.entries(API) as Array<[ApiName, (typeof API)[ApiName]]>).map(([name, route]) => ({
  name,
  route,
  pattern: new RegExp(`^${route.path.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`),
}));

export interface ApiServer {
  server: Server;
  /** Sends an event to every open `/v1/events` stream. */
  broadcast(event: CoreEvent): void;
  listen(): Promise<number>;
  close(): Promise<void>;
}

export function createApiServer(token: string, handlers: Handlers): ApiServer {
  const streams = new Set<ServerResponse>();
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (request: IncomingMessage, url: URL) => {
    const header = request.headers.authorization ?? (url.pathname === EVENTS_PATH && url.searchParams.has("token") ? `Bearer ${url.searchParams.get("token")}` : "");
    const given = Buffer.from(header);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => send(response, errorOf(error)));
  });

  async function handle(request: IncomingMessage, response: ServerResponse) {
    // The token is the protection; CORS only lets a UI served from another local origin send it.
    response.setHeader("access-control-allow-origin", "*");
    if (request.method === "OPTIONS") {
      response.writeHead(204, { "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, PUT" });
      response.end();
      return;
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!authorized(request, url)) throw new CoreError("unauthorized", "missing or wrong bearer token (see core.json)");
    if (url.pathname === EVENTS_PATH && request.method === "GET") {
      openStream(response);
      return;
    }
    for (const { name, route, pattern } of routes) {
      const match = pattern.exec(url.pathname);
      if (!match || route.method !== request.method) continue;
      const query = Object.fromEntries(url.searchParams);
      if ("query" in route) route.query.parse(query);
      let body: unknown = undefined;
      if ("body" in route) body = route.body.parse(await readJson(request));
      const params = Object.fromEntries(Object.entries(match.groups ?? {}).map(([k, v]) => [k, decodeURIComponent(v)]));
      const data = await handlers[name]({ params, query, body });
      send(response, { status: 200, payload: { schemaVersion: ENVELOPE_SCHEMA_VERSION, ok: true, data } });
      return;
    }
    throw new CoreError("not_found", `no endpoint ${request.method} ${url.pathname}`);
  }

  function openStream(response: ServerResponse) {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    response.write(": connected\n\n");
    streams.add(response);
    response.on("close", () => streams.delete(response));
  }

  const heartbeat = setInterval(() => {
    for (const stream of streams) stream.write(": ping\n\n");
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    server,
    broadcast(event) {
      const frame = `data: ${JSON.stringify(event)}\n\n`;
      for (const stream of streams) stream.write(frame);
    },
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", reject);
          resolve((server.address() as { port: number }).port);
        });
      });
    },
    close() {
      clearInterval(heartbeat);
      for (const stream of streams) stream.end();
      streams.clear();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function readJson(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new CoreError("bad_request", "request body too large"));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new CoreError("bad_request", "request body is not JSON"));
      }
    });
    request.on("error", reject);
  });
}

function errorOf(error: unknown): { status: number; payload: unknown } {
  let code: ErrorCode = "internal";
  let message = error instanceof Error ? error.message : String(error);
  if (error instanceof CoreError) code = error.code;
  else if (error instanceof z.ZodError) {
    code = "bad_request";
    message = z.prettifyError(error);
  }
  return { status: STATUS[code], payload: { schemaVersion: ENVELOPE_SCHEMA_VERSION, ok: false, error: { code, message } } };
}

function send(response: ServerResponse, { status, payload }: { status: number; payload: unknown }) {
  if (response.headersSent) {
    response.end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}
