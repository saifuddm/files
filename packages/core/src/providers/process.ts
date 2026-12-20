import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface ProcessResult {
  stdout: string;
  stderr: string;
  /** null when the process was killed (timeout, cancel) or could not start. */
  exitCode: number | null;
  timedOut: boolean;
  /** Killed because `signal` aborted (the core is stopping). */
  cancelled: boolean;
  /** The spawn error (ENOENT when the binary is missing). */
  spawnError: string | null;
}

export interface RunOptions {
  cwd: string;
  stdin?: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** Aborting kills the process group, as a timeout does. */
  signal?: AbortSignal;
}

const MAX_OUTPUT = 8 << 20;

/**
 * Runs a command to completion with a timeout. The child gets its own process group, so a timeout
 * or an abort stops it and everything it started (SIGTERM, then SIGKILL a second later). Output is
 * decoded as a UTF-8 stream, so a character split across chunks stays whole.
 */
export function runProcess(command: string, args: readonly string[], options: RunOptions): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    if (options.signal?.aborted) {
      resolve({ stdout, stderr, exitCode: null, timedOut, cancelled: true, spawnError: null });
      return;
    }
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    };
    const stop = () => {
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 1000).unref();
    };
    const onAbort = () => {
      cancelled = true;
      stop();
    };
    const finish = (result: Pick<ProcessResult, "exitCode" | "spawnError">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (stdout.length < MAX_OUTPUT) stdout += outDecoder.end();
      if (stderr.length < MAX_OUTPUT) stderr += errDecoder.end();
      resolve({ stdout, stderr, timedOut, cancelled, ...result });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += outDecoder.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += errDecoder.write(chunk);
    });
    child.on("error", (error) => finish({ exitCode: null, spawnError: error.message }));
    child.on("close", (code) => finish({ exitCode: timedOut || cancelled ? null : code, spawnError: null }));
    child.stdin.on("error", () => {}); // the child may exit before reading its input
    child.stdin.end(options.stdin ?? "");
  });
}
