import type { ErrorCode } from "@tripup/contracts";

/** An error with an API error code; the HTTP server turns it into the envelope's error. */
export class CoreError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "CoreError";
    this.code = code;
  }
}
