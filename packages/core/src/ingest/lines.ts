import { createReadStream } from "node:fs";
import { createZstdDecompress } from "node:zlib";

export interface Line {
  /** Byte offset of the line's first byte (in decompressed bytes for .zst files). */
  offset: number;
  bytes: Buffer;
}

/**
 * Yields complete (newline-terminated) lines from `start`. A trailing partial line is not yielded,
 * so the caller's consumed offset never moves past the last newline.
 */
export async function* completeLines(path: string, start: number, zstd: boolean): AsyncGenerator<Line> {
  const stream = zstd ? zstdStream(path) : createReadStream(path, { start, highWaterMark: 1 << 20 });
  let offset = zstd ? 0 : start;
  let pending: Buffer[] = [];
  let pendingLength = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let from = 0;
    for (let nl = chunk.indexOf(10, from); nl >= 0; nl = chunk.indexOf(10, from)) {
      const piece = chunk.subarray(from, nl);
      const bytes = pendingLength > 0 ? Buffer.concat([...pending, piece]) : piece;
      pending = [];
      pendingLength = 0;
      yield { offset, bytes };
      offset += bytes.length + 1;
      from = nl + 1;
    }
    if (from < chunk.length) {
      pending.push(chunk.subarray(from));
      pendingLength += chunk.length - from;
    }
  }
}

/** Decompressed bytes of a .zst file; errors of the file stream (ENOENT, EIO) reach the reader. */
function zstdStream(path: string) {
  const decompress = createZstdDecompress();
  const source = createReadStream(path);
  source.on("error", (error) => decompress.destroy(error));
  return source.pipe(decompress);
}
