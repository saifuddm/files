import { isAbsolute, relative, resolve } from "node:path";

/**
 * The Content-Security-Policy for the renderer. Production allows only the app's own files and the
 * core on 127.0.0.1; development adds what Vite's dev server needs (inline preamble, HMR socket).
 */
export function contentSecurityPolicy(dev: boolean): string {
  const directives = [
    "default-src 'none'",
    dev ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
    dev ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    dev ? "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:5733" : "connect-src http://127.0.0.1:*",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ];
  return directives.join("; ");
}

/** A path under `root` for a request path, or null if it would escape `root`. */
export function resolveInside(root: string, requestPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  const path = resolve(root, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  const rel = relative(root, path);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  return path;
}

/** Links the window may hand to the default browser. */
export function isExternalUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:" || protocol === "mailto:";
  } catch {
    return false;
  }
}

/** `scheme://host[:port]` of a URL; unlike `URL.origin`, also for the app's custom scheme (where it is "null"). */
export function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}
