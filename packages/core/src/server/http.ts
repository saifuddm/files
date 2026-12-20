import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { API, ENVELOPE_SCHEMA_VERSION, EVENTS_PATH, type ApiName, type CoreEvent, type ErrorCode } from "@tripup/contracts";
import { CoreError } from "../errors.ts";

/**
 * The core's HTTP server (docs/ARCHITECTURE.md, API): JSON endpoints from the contracts' `API` table
 * in the versioned envelope, bearer-token auth on every request (the `Authorization` header only,
 * the SSE stream included), and an SSE stream of changes on `/v1/events`. Bound to 127.0.0.1 only;
 * a request whose Host is not this server's own (`127.0.0.1:<port>` or `localhost:<port>`) is
 * refused, so a DNS-rebound name cannot reach it, and browsers get CORS only for the app's own
 * origins.
 */

/** The web UI's Vite dev server and the desktop app's `tripup://app` protocol. */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = ["http://127.0.0.1:5733", "http://localhost:5733", "tripup://app"];

export interface RequestInput {
  params: Record<string, string>;
  query: Record<string, string>;
  body: unknown;
}

export type Handlers = { [N in ApiName]: (input: RequestInput) => unknown | Promise<unknown> };

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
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

export function createApiServer(token: string, handlers: Handlers, allowedOrigins: readonly string[] = DEFAULT_ALLOWED_ORIGINS): ApiServer {
  const streams = new Set<ServerResponse>();
  const expected = Buffer.from(`Bearer ${token}`);
  const origins = new Set(allowedOrigins);
  let port = 0;
  const authorized = (request: IncomingMessage) => {
    const given = Buffer.from(request.headers.authorization ?? "");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => send(response, errorOf(error)));
  });

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const host = request.headers.host;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw new CoreError("forbidden", `requests must be addressed to 127.0.0.1:${port} or localhost:${port}`);
    // Non-browser clients (the CLI, Electron main) send no Origin. A browser page gets CORS only for
    // the app's own origins; any other origin is refused outright.
    const origin = request.headers.origin;
    if (origin !== undefined) {
      if (!origins.has(origin)) throw new CoreError("forbidden", `origin ${origin} may not call the Tripup core`);
      response.setHeader("access-control-allow-origin", origin);
      response.setHeader("vary", "origin");
    }
    if (request.method === "OPTIONS") {
      response.writeHead(204, { "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "GET, POST, PUT", "access-control-max-age": "600" });
      response.end();
      return;
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!authorized(request)) throw new CoreError("unauthorized", "missing or wrong bearer token in the Authorization header (see core.json)");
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
          port = (server.address() as { port: number }).port;
          resolve(port);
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
