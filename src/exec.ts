/**
 * Spawn wrapper for `/bin/zsh -l -i -c <command>`.
 *
 * Critical design notes (from research-2026-05-05.md):
 *
 *  - `-l -i` is non-negotiable: it satisfies the hard constraint that
 *    .zprofile + .zshrc must source so aliases, functions, and
 *    lazy-loaders (nvm/bun/pnpm/~/bin) behave as in a real Warp tab.
 *
 *  - `detached: true` calls setsid(2), creating a fresh process group.
 *    This makes `process.kill(-pid, SIG)` reliably kill the entire
 *    subprocess tree (pipelines, backgrounded jobs included). Without
 *    this, child.kill() only signals the immediate child and orphans
 *    grandchildren like `docker pull && docker run`.
 *
 *  - It also avoids the Thorsten Ball / Zed footgun where an
 *    `-i` shell takes the foreground pgroup and doesn't restore it
 *    on exec, killing Ctrl-C in the grandparent terminal.
 *
 *  - TERM=dumb, PAGER=cat neuter the most common interactive-tool
 *    behaviors (less paging on git log, tput coloring) that would
 *    otherwise hang or pollute output.
 *
 *  - Absolute path /bin/zsh, not whatever's first on PATH. Apple's
 *    patched zsh has job-control behavior that Homebrew/nix
 *    versions sometimes lack.
 *
 *  - Timeout escalation: SIGTERM, then SIGKILL 2s later. Mirrors the
 *    spec-compliant client shutdown sequence.
 *
 *  - On exit, return structured result. Non-zero exit is a tool
 *    OUTCOME, not a tool error; we surface exit_code as an integer
 *    and set isError purely for UI rendering.
 */

import { spawn, ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import { checkDenylist, type DenylistMatch } from "./denylist.js";
import { captureStreams, type CaptureResult } from "./output.js";
import { log } from "./log.js";

export const DEFAULT_TIMEOUT_MS = 300_000;       // 5 min
export const MAX_TIMEOUT_MS     = 3_600_000;     // 1 h

export type TerminationReason =
  | "completed"
  | "timeout"
  | "signal:SIGTERM"
  | "signal:SIGKILL"
  | "signal:other"
  | "denied";

export interface ExecRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  extraDenyPatterns?: RegExp[];
}

export interface ExecResult {
  stdoutTail: string;
  stderrTail: string;
  exitCode: number;
  durationMs: number;
  truncated: boolean;
  terminatedBy: TerminationReason;
  fullLogPath?: string;
  /** Present when terminatedBy === "denied". */
  denyReason?: DenylistMatch;
}

/**
 * Live children registry, so a client disconnect can clean up.
 */
const liveChildren = new Set<ChildProcess>();

export function killAllLiveChildren(): void {
  for (const child of liveChildren) {
    try {
      if (child.pid !== undefined) {
        process.kill(-child.pid, "SIGTERM");
      }
    } catch {
      // ignore
    }
  }
}

function clampTimeout(requested?: number): number {
  if (requested === undefined || requested === null || Number.isNaN(requested)) {
    return DEFAULT_TIMEOUT_MS;
  }
  if (requested < 1) return 1;
  if (requested > MAX_TIMEOUT_MS) return MAX_TIMEOUT_MS;
  return Math.floor(requested);
}

export async function execute(req: ExecRequest): Promise<ExecResult> {
  // 1. Denylist gate.
  const deny = checkDenylist(req.command, req.extraDenyPatterns ?? []);
  if (deny) {
    log.warn("denied by denylist", { pattern: deny.pattern, segment: deny.matchedSegment });
    return {
      stdoutTail: "",
      stderrTail:
        `Command blocked by zsh-mcp denylist.\n` +
        `Pattern matched: ${deny.pattern}\n` +
        `Reason: ${deny.description}\n` +
        `Segment: ${deny.matchedSegment}\n\n` +
        `If this is wrong, reword the command — there is no force flag. ` +
        `For one-off overrides, run it yourself in a terminal.`,
      exitCode: 126,
      durationMs: 0,
      truncated: false,
      terminatedBy: "denied",
      denyReason: deny,
    };
  }

  // 2. Resolve env: parent env baseline, then our quieters, then caller's overrides.
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    TERM: "dumb",
    PAGER: "cat",
    ...(req.env ?? {}),
  };

  const timeoutMs = clampTimeout(req.timeoutMs);
  const cwd = req.cwd ?? process.env.HOME ?? "/";

  log.info("execute", { cmd: req.command.slice(0, 200), cwd, timeoutMs });

  const startedAt = performance.now();
  const child = spawn("/bin/zsh", ["-l", "-i", "-c", req.command], {
    detached: true,
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  liveChildren.add(child);

  // 3. Output capture.
  const capturePromise: Promise<CaptureResult> = captureStreams(child.stdout!, child.stderr!);

  // 4. Timeout escalation.
  let terminationReason: TerminationReason = "completed";
  let timedOut = false;

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    terminationReason = "timeout";
    try {
      if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
    } catch (err) {
      log.warn("SIGTERM failed", { err: String(err) });
    }
    setTimeout(() => {
      try {
        if (child.pid !== undefined && child.exitCode === null) {
          process.kill(-child.pid, "SIGKILL");
        }
      } catch {
        // ignore
      }
    }, 2_000).unref();
  }, timeoutMs);

  // 5. Wait for exit + capture completion.
  const exitInfo = await new Promise<{ code: number; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("exit", (code, signal) => {
        clearTimeout(timeoutHandle);
        resolve({ code: code ?? -1, signal });
      });
      child.once("error", (err) => {
        log.error("child spawn error", { err: String(err) });
        clearTimeout(timeoutHandle);
        resolve({ code: -1, signal: null });
      });
    },
  );
  const capture = await capturePromise;
  liveChildren.delete(child);

  // 6. Synthesize termination reason.
  if (!timedOut) {
    if (exitInfo.signal === "SIGTERM") terminationReason = "signal:SIGTERM";
    else if (exitInfo.signal === "SIGKILL") terminationReason = "signal:SIGKILL";
    else if (exitInfo.signal !== null) terminationReason = "signal:other";
    else terminationReason = "completed";
  }

  const durationMs = Math.round(performance.now() - startedAt);

  // exitCode convention: signal->128+signum if no code; otherwise the integer code.
  let exitCode = exitInfo.code;
  if (exitCode === -1 && exitInfo.signal !== null) {
    // Approximation; Node doesn't give us the numeric signal directly.
    exitCode = 128;
  }

  return {
    stdoutTail: capture.stdout.tail,
    stderrTail: capture.stderr.tail,
    exitCode,
    durationMs,
    truncated: capture.stdout.truncated || capture.stderr.truncated,
    terminatedBy: terminationReason,
    fullLogPath: capture.fullLogPath,
  };
}
