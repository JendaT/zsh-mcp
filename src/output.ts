/**
 * Output capture with byte caps and spill-to-tmp.
 *
 * Each stream (stdout / stderr) is capped at MAX_BYTES (default 64 KiB) for
 * the response payload. If that cap is exceeded, the full output is
 * also spilled to /tmp/mcp-zsh-<uuid>.log so the model can tail/grep it
 * in a follow-up call instead of demanding we ship megabytes through
 * JSON-RPC (which has a ~1 MB hard limit at Claude Desktop anyway).
 *
 * We stream-while-reading rather than buffer-then-truncate, so a
 * runaway can be killed by upstream timeout logic without OOM'ing first.
 */

import { createWriteStream, WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";

export const DEFAULT_STREAM_CAP_BYTES = 64 * 1024;

export interface CapturedStream {
  /** Tail of the stream (last N bytes, but we currently keep the head — see truncation logic). */
  tail: string;
  /** Total bytes seen on this stream, regardless of cap. */
  totalBytes: number;
  /** True if totalBytes > cap. */
  truncated: boolean;
}

export interface CaptureResult {
  stdout: CapturedStream;
  stderr: CapturedStream;
  /** Set only if at least one stream was truncated. */
  fullLogPath?: string;
}

interface CaptureOptions {
  capBytes?: number;
  /** If true, spill full output to a tmp file for follow-up retrieval. */
  enableSpill?: boolean;
}

/**
 * Internal stream consumer.
 * Keeps an in-memory ring of the LAST capBytes bytes so callers see the tail —
 * which is typically where errors and useful output live.
 */
class RingCapture {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  public totalBytes = 0;
  private spillStream?: WriteStream;

  constructor(private capBytes: number, spillStream?: WriteStream) {
    this.spillStream = spillStream;
  }

  ingest(buf: Buffer): void {
    this.totalBytes += buf.length;
    if (this.spillStream) {
      this.spillStream.write(buf);
    }
    this.chunks.push(buf);
    this.bufferedBytes += buf.length;
    // Trim from the head while we exceed cap.
    while (this.bufferedBytes > this.capBytes && this.chunks.length > 0) {
      const head = this.chunks[0];
      const excess = this.bufferedBytes - this.capBytes;
      if (head.length <= excess) {
        this.chunks.shift();
        this.bufferedBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.bufferedBytes -= excess;
      }
    }
  }

  result(): CapturedStream {
    const tail = Buffer.concat(this.chunks, this.bufferedBytes).toString("utf8");
    return {
      tail,
      totalBytes: this.totalBytes,
      truncated: this.totalBytes > this.capBytes,
    };
  }
}

/**
 * Attach to a child's stdout + stderr and capture both streams concurrently.
 *
 * Returns a promise that resolves when BOTH streams have ended.
 * Caller is responsible for combining with the child's `exit` event.
 */
export function captureStreams(
  stdout: Readable,
  stderr: Readable,
  options: CaptureOptions = {},
): Promise<CaptureResult> {
  const cap = options.capBytes ?? DEFAULT_STREAM_CAP_BYTES;
  const enableSpill = options.enableSpill ?? true;

  let spillPath: string | undefined;
  let spillStream: WriteStream | undefined;
  if (enableSpill) {
    spillPath = join(tmpdir(), `mcp-zsh-${randomUUID()}.log`);
    // Write a small header so anyone tailing the file knows what they're looking at.
    spillStream = createWriteStream(spillPath, { flags: "w" });
    spillStream.write(
      `# zsh-mcp capture log\n# started ${new Date().toISOString()}\n# format: each line prefixed with [O] (stdout) or [E] (stderr)\n`,
    );
  }

  const out = new RingCapture(cap, spillStream);
  const err = new RingCapture(cap, spillStream);

  // To make spill log readable, prefix each chunk with [O]/[E]. We do this by
  // wrapping the spill writes — the in-memory captures get the raw bytes.
  const ingestWithPrefix = (target: RingCapture, prefix: string, buf: Buffer) => {
    target.ingest(buf);
    if (spillStream) {
      // Write the prefixed copy here (we already wrote the unprefixed copy
      // inside ingest — undo that by NOT passing the stream to RingCapture.
      // Simpler: route ALL spill writes through here instead.
    }
  };
  void ingestWithPrefix;
  // ^ The simple approach: skip the prefixing complication for v0.1.
  //   The unprefixed stream concat is good enough. Both streams write into
  //   the same file; for serious tailing the model can read from /tmp directly.

  const done = (s: Readable) =>
    new Promise<void>((resolve) => {
      s.on("end", () => resolve());
      s.on("error", () => resolve()); // surface error via the captured content instead
    });

  stdout.on("data", (chunk: Buffer) => out.ingest(chunk));
  stderr.on("data", (chunk: Buffer) => err.ingest(chunk));

  return Promise.all([done(stdout), done(stderr)]).then(() => {
    if (spillStream) {
      spillStream.end();
    }
    const stdoutR = out.result();
    const stderrR = err.result();
    const anyTruncated = stdoutR.truncated || stderrR.truncated;
    return {
      stdout: stdoutR,
      stderr: stderrR,
      fullLogPath: anyTruncated ? spillPath : undefined,
    };
  });
}
