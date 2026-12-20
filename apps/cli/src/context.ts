import { createInterface } from "node:readline/promises";
import { homedir } from "node:os";
import { ApiError, ENVELOPE_SCHEMA_VERSION, type ErrorCode } from "@tripup/contracts";
import { defaultDataDir, type CoreOptions } from "@tripup/core";

/**
 * What every command runs with: where the data and logs are, and the terminal. Tests build their
 * own with a temp data dir, captured output, and a scripted TTY.
 */
export interface Context {
  dataDir: string;
  home: string;
  io: Io;
  /** Options for a core this process starts (the bundle's worker file; test providers). */
  coreOptions: Partial<CoreOptions>;
  /** How long to wait for another command's in-process core (default LOCK_WAIT_MS); tests shorten it. */
  lockWaitMs?: number;
}

export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  /** stdin and stdout are both a terminal: a person can confirm. */
  interactive: boolean;
  /** Asks a yes/no question on the terminal; only called when `interactive`. */
  confirm(question: string): Promise<boolean>;
}

export function nodeIo(): Io {
  return {
    stdout: (text) => process.stdout.write(text.endsWith("\n") ? text : `${text}\n`),
    stderr: (text) => process.stderr.write(text.endsWith("\n") ? text : `${text}\n`),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    async confirm(question) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
      } finally {
        rl.close();
      }
    },
  };
}

export function nodeContext(coreOptions: Partial<CoreOptions> = {}): Context {
  return { dataDir: defaultDataDir(), home: homedir(), io: nodeIo(), coreOptions };
}

/** Exit codes, as Hex's CLI: 0 done, 1 refused or failed, 2 usage, 3 the core is not running. */
export const EXIT = { ok: 0, failed: 1, usage: 2, noCore: 3 } as const;

/** A failure with the envelope's error code; the exit code follows from the code. */
export class CliError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "CliError";
    this.code = code;
  }
}

export const usageError = (message: string) => new CliError("bad_request", message);

export function exitCodeOf(code: ErrorCode): number {
  if (code === "bad_request") return EXIT.usage;
  if (code === "core_unavailable") return EXIT.noCore;
  return EXIT.failed;
}

export function errorOf(error: unknown): { code: ErrorCode; message: string } {
  if (error instanceof CliError || error instanceof ApiError) return { code: error.code, message: error.message };
  if (error instanceof Error && error.name === "CoreError" && "code" in error) return { code: error.code as ErrorCode, message: error.message };
  return { code: "internal", message: error instanceof Error ? error.message : String(error) };
}

export const okEnvelope = (data: unknown) => ({ schemaVersion: ENVELOPE_SCHEMA_VERSION, ok: true as const, data });
export const errorEnvelope = (error: { code: ErrorCode; message: string }) => ({ schemaVersion: ENVELOPE_SCHEMA_VERSION, ok: false as const, error });
