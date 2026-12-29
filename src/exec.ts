/**
 * Spawn wrapper for `/bin/zsh -l -i -c <command>`.
 *
 * Critical design notes:
 *
 *  - `-l -i` is non-negotiable: .zprofile + .zshrc must source so aliases,
 *    functions, and lazy-loaders (nvm/bun/pnpm/~/bin) behave as in a real
 *    terminal tab.
 *
 *  - `detached: true` calls setsid(2), creating a fresh process group, so
 *    `process.kill(-pid, SIG)` reaches the entire tree (pipelines and
 *    backgrounded jobs included), not just the immediate child. It also
 *    avoids the Thorsten Ball / Zed footgun where an `-i` shell takes the
 *    foreground pgroup and kills Ctrl-C in the grandparent terminal.
 *
 *  - TERM=dumb, PAGER=cat neuter paging and tput coloring that would
 *    otherwise hang or pollute output.
 *
 *  - Absolute path /bin/zsh, not whatever's first on PATH.
 *
 *  - Stopping a command kills zsh itself first. An interactive zsh ignores
 *    SIGTERM, so signalling the group alone would end the current command and
 *    let zsh start the NEXT one in the line. The rest of the group then gets
 *    SIGTERM, and SIGKILL 2s later.
 *
 *  - Non-zero exit is a tool OUTCOME, not a tool error; exit_code carries it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { performance } from "node:perf_hooks";
import { checkDenylist, type DenylistMatch } from "./denylist.js";
import { captureStreams } from "./output.js";
import { log } from "./log.js";

export const DEFAULT_TIMEOUT_MS = 300_000;       // 5 min
export const MAX_TIMEOUT_MS     = 3_600_000;     // 1 h
const KILL_GRACE_MS   = 2_000;
/** How long to wait for the last output once zsh has exited. */
const OUTPUT_GRACE_MS = 500;

export type TerminationReason =
  | "completed"
  | "timeout"
  | "cancelled"
  | "signal:SIGTERM"
  | "signal:SIGKILL"
  | "signal:other"
  | "spawn_error"
  | "denied";

export interface ExecRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  extraDenyPatterns?: RegExp[];
  /** Aborting it stops the command. */
  signal?: AbortSignal;
}

export interface ExecResult {
  stdoutTail: string;
  stderrTail: string;
  exitCode: number;
  durationMs: number;
  truncated: boolean;
  terminatedBy: TerminationReason;
  fullLogPath?: string;
  /** Set when something about the run needs explaining. */
  note?: string;
  /** Present when terminatedBy === "denied". */
  denyReason?: DenylistMatch;
}

/** Live children, so a client disconnect can clean up. */
const liveChildren = new Set<ChildProcess>();

function signalQuietly(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

/** Stop a command and everything it started. See the header for the order. */
function stop(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) return;
  signalQuietly(pid, "SIGKILL");
  signalQuietly(-pid, "SIGTERM");
  setTimeout(() => signalQuietly(-pid, "SIGKILL"), KILL_GRACE_MS);
}

/** Stop every running command; resolves once they had time to exit. */
export async function killAllLiveChildren(): Promise<void> {
  if (liveChildren.size === 0) return;
  for (const child of liveChildren) stop(child);
  await delay(KILL_GRACE_MS + 100);
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function clampTimeout(requested?: number): number {
  if (requested === undefined || Number.isNaN(requested)) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(requested), 1), MAX_TIMEOUT_MS);
}

/** A result for a command that never ran. */
function notRun(terminatedBy: TerminationReason, exitCode: number, message: string): ExecResult {
  return { stdoutTail: "", stderrTail: message, exitCode, durationMs: 0, truncated: false, terminatedBy };
}

export async function execute(req: ExecRequest): Promise<ExecResult> {
  const home = process.env.HOME ?? homedir();
  const cwd = (req.cwd ?? home).replace(/^~(?=\/|$)/, home);

  // 1. Denylist gate.
  const deny = checkDenylist(req.command, req.extraDenyPatterns ?? [], { cwd });
  if (deny) {
    log.warn("denied by denylist", { pattern: deny.pattern, segment: deny.matchedSegment });
    const message =
      `Command blocked by zsh-mcp denylist.\n` +
      `Rule: ${deny.pattern}\n` +
      `Reason: ${deny.description}\n\n` +
      `There is no force flag. If this really is intended, ` +
      `the user can run it themselves in a terminal.`;
    return { ...notRun("denied", 126, message), denyReason: deny };
  }

  // 2. Check the folder here: spawn would report it as "/bin/zsh ENOENT".
  const isDirectory = await stat(cwd).then((s) => s.isDirectory(), () => false);
  if (!isDirectory) {
    return notRun("spawn_error", 127, `Working directory does not exist or is not a folder: ${cwd}`);
  }
  if (req.signal?.aborted) return notRun("cancelled", 130, "Cancelled before it started.");

  // 3. Env: parent env baseline, then our quieters, then caller's overrides.
  const env = { ...process.env, TERM: "dumb", PAGER: "cat", ...(req.env ?? {}) };
  const timeoutMs = clampTimeout(req.timeoutMs);
  log.info("execute", { cmd: req.command.slice(0, 200), cwd, timeoutMs });

  const startedAt = performance.now();
  const child = spawn("/bin/zsh", ["-l", "-i", "-c", req.command], {
    detached: true,
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  liveChildren.add(child);
  const capture = captureStreams(child.stdout, child.stderr);

  // 4. Timeout and cancellation.
  let stoppedBy: "timeout" | "cancelled" | undefined;
  const stopFor = (reason: "timeout" | "cancelled") => {
    if (stoppedBy) return;
    stoppedBy = reason;
    stop(child);
  };
  const timer = setTimeout(() => stopFor("timeout"), timeoutMs);
  const onAbort = () => stopFor("cancelled");
  req.signal?.addEventListener("abort", onAbort, { once: true });

  // 5. Wait for zsh itself, then briefly for the last output. A background job
  //    can hold the pipes open for as long as it runs; don't wait for that.
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(
    (resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", (error) => resolve({ code: null, signal: null, error }));
    },
  );
  clearTimeout(timer);
  req.signal?.removeEventListener("abort", onAbort);
  const stillOpen = await Promise.race([
    capture.ended.then(() => false),
    delay(stoppedBy ? KILL_GRACE_MS + OUTPUT_GRACE_MS : OUTPUT_GRACE_MS).then(() => true),
  ]);
  const output = await capture.finish();
  liveChildren.delete(child);

  // 6. Result.
  const result: ExecResult = {
    stdoutTail: output.stdout.tail,
    stderrTail: output.stderr.tail,
    exitCode: exit.code ?? 128,
    durationMs: Math.round(performance.now() - startedAt),
    truncated: output.stdout.truncated || output.stderr.truncated,
    terminatedBy: "completed",
    fullLogPath: output.fullLogPath,
  };
  if (exit.error) {
    log.error("child spawn error", { err: String(exit.error) });
    result.terminatedBy = "spawn_error";
    result.exitCode = 127;
    result.stderrTail += `Could not start zsh: ${exit.error.message}`;
  } else if (stoppedBy) {
    result.terminatedBy = stoppedBy;
    result.exitCode = stoppedBy === "timeout" ? 124 : 130;
  } else if (exit.signal) {
    result.terminatedBy =
      exit.signal === "SIGTERM" ? "signal:SIGTERM"
      : exit.signal === "SIGKILL" ? "signal:SIGKILL"
      : "signal:other";
  } else if (stillOpen) {
    result.note =
      "A background process is still running and still holds this command's output. " +
      "Output after this point is discarded, and the process may stop when the server does. " +
      "For a long-lived job, redirect its output: nohup cmd > file.log 2>&1 &";
  }
  return result;
}
