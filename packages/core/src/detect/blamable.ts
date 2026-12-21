import { execFileSync } from "node:child_process";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { realpathOrNull, statOrNull } from "../fs.ts";

/** Files larger than this are never read for a provider (the catalog's limit). */
const MAX_SHARED_BYTES = 1 << 20;

/**
 * Which project files a correction may blame (docs/ARCHITECTURE.md, Detectors: corrections name the
 * file that misled the agent). Only these are labeled for the classifier, shown to it, joined to the
 * catalog, or fixed, so secrets and generated files never leave the Mac through attribution.
 */

const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".icns", ".svg", ".pdf", ".zip", ".gz", ".tgz", ".zst", ".bz2", ".xz", ".7z",
  ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".mp4", ".mov", ".wav", ".wasm", ".dylib", ".so", ".a", ".o", ".node", ".exe", ".bin",
  ".db", ".sqlite", ".sqlite3", ".jar", ".class", ".pyc",
]);
/** Directories whose files are generated or vendored: blaming them would be fixed in the wrong place. */
const GENERATED_DIRS = new Set([".git", "node_modules", "dist", "build", "out", ".next", ".turbo", "coverage", "vendor", ".venv", "venv", "__pycache__", "DerivedData", "Pods"]);
const SECRET_NAME = /^(\.env.*|\.envrc|\.npmrc|\.netrc|\.pypirc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\..*)?|secrets?(\..*)?|.*\.(pem|key|p8|p12|pfx|keystore|jks|kdbx|mobileprovision|provisionprofile|cer|crt|der|gpg|asc))$/i;

/** A file that may hold credentials: never shown to a provider. */
export function isSecretPath(relPath: string): boolean {
  return SECRET_NAME.test(basename(relPath));
}

/** A path outside any project (a global document) that may be shown to a provider: not a secret, not binary. */
export function isShareableGlobalPath(path: string): boolean {
  return !isSecretPath(path) && !BINARY_EXTENSIONS.has(extname(path).toLowerCase());
}

/** A project-relative path a correction may blame, by its path alone: inside the project, text, not generated, not a secret. */
export function isBlamablePath(relPath: string): boolean {
  if (relPath === "" || isAbsolute(relPath)) return false;
  const parts = relPath.split(sep);
  if (parts.some((part) => part === ".." || GENERATED_DIRS.has(part))) return false;
  return !BINARY_EXTENSIONS.has(extname(relPath).toLowerCase()) && !isSecretPath(relPath);
}

/**
 * The files git tracks at a working tree's root, from one `git ls-files -z` per root, cached for the
 * object's lifetime (one detection pass). Null when the root is not a readable git working tree (a
 * deleted worktree): the caller falls back to the main checkout.
 */
export class TrackedFiles {
  private readonly cache = new Map<string, { files: Set<string> | null; at: number }>();
  /** How long a root's list is reused; Infinity for one pass. */
  private readonly maxAgeMs: number;

  constructor(maxAgeMs = Infinity) {
    this.maxAgeMs = maxAgeMs;
  }

  at(root: string): Set<string> | null {
    const cached = this.cache.get(root);
    if (cached && Date.now() - cached.at < this.maxAgeMs) return cached.files;
    let files: Set<string> | null;
    try {
      const out = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
      files = new Set(out.split("\0").filter(Boolean).map((path) => (sep === "/" ? path : path.split("/").join(sep))));
    } catch {
      files = null;
    }
    this.cache.set(root, { files, at: Date.now() });
    return files;
  }
}

/**
 * The canonical path of a project file that may be shown to a provider, or changed by a fix: at the
 * first of `roots` (the session's worktree, then the main checkout) that is a git working tree and has
 * the file, the file's realpath must stay inside that root's realpath, its path there must be blamable
 * and tracked by that root's git, and it must be a regular file of at most 1 MB. Null otherwise. Every
 * reader and writer goes through this, so a symlink or another checkout never stands in for the file
 * that was checked.
 */
export function resolveProjectFile(relPath: string, roots: Array<string | null | undefined>, tracked: Pick<TrackedFiles, "at">): string | null {
  if (!isBlamablePath(relPath)) return null;
  for (const root of roots) {
    if (!root) continue;
    const realRoot = realpathOrNull(root);
    const files = realRoot ? tracked.at(realRoot) : null;
    if (!realRoot || !files) continue;
    const real = realpathOrNull(join(root, relPath));
    if (!real) continue; // not in this checkout: try the next
    const rel = relative(realRoot, real);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || !isBlamablePath(rel) || !files.has(rel)) return null;
    const stat = statOrNull(real);
    return stat?.isFile() && stat.size <= MAX_SHARED_BYTES ? real : null;
  }
  return null;
}

/** Shared by the core's request handlers: git lists are reused for 30 seconds. */
export const sharedTrackedFiles = new TrackedFiles(30_000);
