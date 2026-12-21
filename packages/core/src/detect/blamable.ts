import { execFileSync } from "node:child_process";
import { basename, extname, isAbsolute, sep } from "node:path";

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
const SECRET_NAME = /^(\.env(\..*)?|\.envrc|\.npmrc|\.netrc|\.pypirc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|credentials(\..*)?|secrets?(\..*)?|.*\.(pem|key|p8|p12|pfx|keystore|jks|kdbx|mobileprovision|provisionprofile|cer|crt|der|gpg|asc))$/i;

/** A file that may hold credentials: never shown to a provider. */
export function isSecretPath(relPath: string): boolean {
  return SECRET_NAME.test(basename(relPath));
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
  private readonly cache = new Map<string, Set<string> | null>();

  at(root: string): Set<string> | null {
    let files = this.cache.get(root);
    if (files !== undefined) return files;
    try {
      const out = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
      files = new Set(out.split("\0").filter(Boolean).map((path) => (sep === "/" ? path : path.split("/").join(sep))));
    } catch {
      files = null;
    }
    this.cache.set(root, files);
    return files;
  }

  /** The path is tracked at the first of `roots` that is a git working tree; false when none is. */
  tracked(relPath: string, roots: Array<string | null>): boolean {
    for (const root of roots) {
      const files = root ? this.at(root) : null;
      if (files) return files.has(relPath);
    }
    return false;
  }
}
