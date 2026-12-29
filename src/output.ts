/**
 * Output capture with byte caps and spill-to-disk.
 *
 * Each stream (stdout / stderr) is capped at 64 KiB for the response payload;
 * callers get the tail, where errors and results usually live. Only when a
 * stream exceeds that cap is the full output also written to a file, so the
 * model can tail/grep it in a follow-up call instead of shipping megabytes
 * through JSON-RPC (which has a ~1 MB hard limit at Claude Desktop anyway).
 *
 * Command output can contain secrets, so spill files are private to the user
 * (directory 0700, files 0600), size-capped, and pruned after a week.
 */

import { createWriteStream, type WriteStream } from "node:fs";
import { chmod, lstat, mkdir, readdir, unlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { log } from "./log.js";

export const DEFAULT_STREAM_CAP_BYTES = 64 * 1024;
export const DEFAULT_SPILL_CAP_BYTES = 100 * 1024 * 1024;
const SPILL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SPILL_NAME = /^mcp-zsh-[0-9a-f-]{36}\.log$/;

export const spillDir = () => join(homedir(), "Library", "Caches", "zsh-mcp");

export interface CapturedStream {
  /** Last N bytes of the stream. */
  tail: string;
  /** Total bytes seen on this stream, regardless of cap. */
  totalBytes: number;
  /** True if totalBytes > cap. */
  truncated: boolean;
}

export interface CaptureResult {
  stdout: CapturedStream;
  stderr: CapturedStream;
  /** Set only if at least one stream was truncated and the file could be written. */
  fullLogPath?: string;
}

export interface Capture {
  /** Resolves when both streams have ended. */
  ended: Promise<void>;
  /**
   * Stop collecting and return what arrived. Streams that are still open keep
   * being drained and discarded, so a background job writing to them survives.
   */
  finish(): Promise<CaptureResult>;
}

interface CaptureOptions {
  capBytes?: number;
  spillCapBytes?: number;
  dir?: string;
}

/** Keeps the last capBytes bytes of a stream. */
class RingCapture {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  totalBytes = 0;

  constructor(private capBytes: number) {}

  ingest(buf: Buffer): void {
    this.totalBytes += buf.length;
    this.chunks.push(buf);
    this.bufferedBytes += buf.length;
    while (this.bufferedBytes > this.capBytes) {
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

  get truncated(): boolean {
    return this.totalBytes > this.capBytes;
  }

  result(): CapturedStream {
    return {
      tail: Buffer.concat(this.chunks, this.bufferedBytes).toString("utf8"),
      totalBytes: this.totalBytes,
      truncated: this.truncated,
    };
  }
}

/** Both streams, in arrival order. Held in memory until start(), then on disk. */
class Spill {
  private pending: Buffer[] = [];
  private file?: WriteStream;
  private opening?: Promise<void>;
  private failed = false;
  private bytes = 0;
  private readonly path: string;

  constructor(private dir: string, private capBytes: number) {
    this.path = join(dir, `mcp-zsh-${randomUUID()}.log`);
  }

  add(buf: Buffer): void {
    if (this.failed || this.bytes >= this.capBytes) return;
    const room = this.capBytes - this.bytes;
    const part = buf.length > room ? buf.subarray(0, room) : buf;
    this.bytes += buf.length;
    this.write(part);
    if (this.bytes >= this.capBytes) {
      this.write(Buffer.from(`\n# zsh-mcp: log stopped at ${this.capBytes} bytes\n`));
    }
  }

  private write(buf: Buffer): void {
    if (this.file) this.file.write(buf);
    else this.pending.push(buf);
  }

  start(): void {
    this.opening ??= this.open().catch((err) => this.fail(err));
  }

  private async open(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
    const file = createWriteStream(this.path, { flags: "wx", mode: 0o600 });
    // Without a listener, a full disk would crash the whole server.
    file.on("error", (err) => this.fail(err));
    for (const buf of this.pending) file.write(buf);
    this.pending = [];
    this.file = file;
  }

  private fail(err: unknown): void {
    this.failed = true;
    this.pending = [];
    log.warn("could not write the full output log", { err: String(err) });
  }

  /** Close the file. Returns its path, or undefined if none was needed or it failed. */
  async finish(): Promise<string | undefined> {
    if (!this.opening) return undefined;
    await this.opening;
    const file = this.file;
    if (file && !this.failed) {
      await new Promise<void>((resolve) => {
        file.once("close", () => resolve());
        file.end();
      });
    }
    return this.failed ? undefined : this.path;
  }
}

/** Attach to a child's stdout + stderr and capture both concurrently. */
export function captureStreams(stdout: Readable, stderr: Readable, options: CaptureOptions = {}): Capture {
  const cap = options.capBytes ?? DEFAULT_STREAM_CAP_BYTES;
  const spill = new Spill(options.dir ?? spillDir(), options.spillCapBytes ?? DEFAULT_SPILL_CAP_BYTES);
  const out = new RingCapture(cap);
  const err = new RingCapture(cap);
  let collecting = true;

  const attach = (stream: Readable, ring: RingCapture) => {
    stream.on("data", (chunk: Buffer) => {
      if (!collecting) return;
      ring.ingest(chunk);
      spill.add(chunk);
      if (ring.truncated) spill.start();
    });
    return new Promise<void>((resolve) => {
      stream.on("close", () => resolve());
      stream.on("end", () => resolve());
      stream.on("error", () => resolve());
    });
  };
  const ended = Promise.all([attach(stdout, out), attach(stderr, err)]).then(() => undefined);

  return {
    ended,
    async finish() {
      collecting = false;
      const fullLogPath = await spill.finish();
      return { stdout: out.result(), stderr: err.result(), fullLogPath };
    },
  };
}

/**
 * Delete old spill files. Also clears what v0.1 left in the temp folders: it
 * wrote a world-readable log for every command and never removed it.
 */
export async function pruneOldLogs(now = Date.now()): Promise<number> {
  const places = [
    { dir: spillDir(), maxAgeMs: SPILL_MAX_AGE_MS },
    ...[...new Set([tmpdir(), "/tmp"])].map((dir) => ({ dir, maxAgeMs: 60 * 60 * 1000 })),
  ];
  let removed = 0;
  for (const { dir, maxAgeMs } of places) {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names.filter((n) => SPILL_NAME.test(n))) {
      const path = join(dir, name);
      try {
        const info = await lstat(path);
        if (info.isFile() && info.uid === process.getuid?.() && now - info.mtimeMs > maxAgeMs) {
          await unlink(path);
          removed++;
        }
      } catch {
        // Already gone, or not ours to touch.
      }
    }
  }
  return removed;
}
