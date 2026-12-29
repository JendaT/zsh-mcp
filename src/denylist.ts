/**
 * Catastrophic-only denylist.
 *
 * Permissive-by-default: only block operations that are
 *   (a) irreversible damage to out-of-project state, OR
 *   (b) destruction of last-resort recovery (Time Machine, APFS snapshots), OR
 *   (c) system-posture changes (SIP, Gatekeeper, LaunchDaemons).
 *
 * Intentional developer pain (rm -rf node_modules, git reset --hard,
 * docker system prune -af, brew uninstall, etc.) is NOT blocked.
 * Blocking those produces approval fatigue.
 *
 * This is an accident backstop, NOT a security boundary. Anything that hides
 * the command (a script file, python, base64, a variable holding the path)
 * passes. The client's approval prompt is the real guard.
 *
 * How it works: parseShell() splits the line into the commands it would start,
 * then each command is judged by its name and arguments. So a commit message
 * that mentions a dangerous command is fine, while the same text as a real
 * command is caught on any line, after any separator, in any argument, and
 * inside `sudo`, `zsh -c '...'`, `ssh host '...'`, `$(...)` or a heredoc
 * piped to a shell.
 */

import { posix } from "node:path";
import { homedir } from "node:os";
import { parseShell, type Command, type Pipeline } from "./shell-parse.js";

export interface DenylistMatch {
  pattern: string;
  description: string;
  matchedSegment: string;
}

export interface DenylistOptions {
  /** Directory the command starts in; lets `rm -rf *` be judged. */
  cwd?: string;
}

interface Context {
  /** Current directory, or null once it can't be known. */
  cwd: string | null;
  /** True inside `ssh host '...'`: the paths belong to another machine. */
  remote: boolean;
  depth: number;
}

type Hit = Pick<DenylistMatch, "pattern" | "description">;

const MAX_DEPTH = 8;

// ---------------------------------------------------------------- paths

/** Stand-in for the home directory, so `~`, `$HOME` and `/Users/me` compare equal. */
const HOME = "/~";

interface Target {
  path: string;
  /** Written relative to the current directory. */
  relative: boolean;
}

/** Resolve a word to a normalized path. Null when it depends on something unknown. */
function resolvePath(word: string, cwd: string | null): Target | null {
  let p = word.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, "~").replace(/^~[\w.-]*(?=\/|$)/, HOME);
  const relative = !p.startsWith("/");
  if (relative) {
    if (cwd === null || /^[$`]/.test(p)) return null;
    p = `${cwd}/${p}`;
  }
  // `dir/*` empties dir, which is as bad as deleting it, except for scratch space.
  if (!/^\/private\/(?:tmp|var\/folders|var\/tmp)\/[^/]+\/*$/.test(p)) p = p.replace(/\/(?:\*+|\.\*|\{\*,\.\*\}|\{\.\*,\*\})\/*$/, "/");
  p = posix.normalize(p).replace(/(.)\/+$/, "$1");
  const home = homedir();
  if (home.length > 1 && (p === home || p.startsWith(`${home}/`))) p = HOME + p.slice(home.length);
  return { path: p.replace(/^\/(?:Users|home)\/[^/*]+(?=\/|$)/, HOME), relative };
}

/** Root and the macOS system trees, including everything below them. */
function isSystemTree({ path, relative }: Target, remote: boolean): boolean {
  if (/^\/(?:System|Library|usr|bin|sbin|private)?$/.test(path)) return true;
  // Below a system tree: only for absolute paths on this Mac. Another machine
  // has a different layout, and `cd` into such a tree is a deliberate step.
  if (relative || remote) return false;
  if (/^\/private\/(?:tmp|var\/folders|var\/tmp)\/./.test(path)) return false; // scratch space
  return /^\/(?:System|Library|usr|bin|sbin|private)\//.test(path);
}

/** Places where a recursive delete is never routine. Paths inside them are the user's call. */
function isIrreplaceable(t: Target, remote: boolean): boolean {
  return (
    t.path === HOME ||
    isSystemTree(t, remote) ||
    /^\/(?:Users|home|root|Applications|Volumes|opt|opt\/homebrew|etc|var|dev|boot|lib)$/.test(t.path) ||
    /^\/Volumes\/[^/]+$/.test(t.path) || // a mounted disk
    /^\/volume\d+(?:\/[^/]+)?$/.test(t.path) // a Synology volume or shared folder
  );
}

const RAW_DISK = /^\/dev\/(?:r?disk\d|sd[a-z]|hd[a-z]|vd[a-z]|nvme\d|sata\d|md\d|mapper\/)/;

// ------------------------------------------------------------- wrappers

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "su"]);
const KEYWORDS = new Set([
  "{", "}", "!", "if", "then", "elif", "else", "while", "until", "do", "time",
  "command", "builtin", "exec", "noglob", "nocorrect", "coproc", "nohup", "-",
]);
/** Commands that run another command: the options that take a value, and leading operands to skip. */
const WRAPPERS: Record<string, { valued: RegExp; operands: number }> = {
  sudo: { valued: /^-[ughpCTUDRrt]$/, operands: 0 },
  doas: { valued: /^-[uC]$/, operands: 0 },
  env: { valued: /^-[uCSP]$/, operands: 0 },
  nice: { valued: /^-n$/, operands: 0 },
  caffeinate: { valued: /^-[tw]$/, operands: 0 },
  timeout: { valued: /^-[sk]$/, operands: 1 },
  gtimeout: { valued: /^-[sk]$/, operands: 1 },
  xargs: { valued: /^-[InPLJRsEd]$/, operands: 0 },
};
const SSH_VALUED = /^-[BbcDEeFIiJLlmOoPpQRSWw]$/;

const commandName = (word: string) => posix.basename(word);
const isAssignment = (word: string) => /^[A-Za-z_]\w*\+?=/.test(word);

/** Strip assignments, shell keywords and wrappers, leaving the command that really runs. */
function unwrap(argv: string[]): string[] {
  let a = argv;
  for (;;) {
    if (a.length === 0) return a;
    if (isAssignment(a[0]) || KEYWORDS.has(a[0])) {
      a = a.slice(1);
      continue;
    }
    const wrapper = Object.hasOwn(WRAPPERS, commandName(a[0])) ? WRAPPERS[commandName(a[0])] : undefined;
    if (!wrapper) return a;
    let i = 1;
    while (i < a.length && (a[i].startsWith("-") || isAssignment(a[i]))) {
      i += wrapper.valued.test(a[i]) ? 2 : 1;
    }
    a = a.slice(i + wrapper.operands);
  }
}

/** The script a `sh -c`-style command would run, if any. */
function inlineScript(args: string[]): string | undefined {
  const c = args.findIndex((a) => /^-[a-zA-Z]*c$/.test(a));
  return c < 0 ? undefined : args.slice(c + 1).find((a) => !a.startsWith("-"));
}

// ---------------------------------------------------------------- rules

const hit = (pattern: string, description: string): Hit => ({ pattern, description });
const isFlag = (a: string) => a.startsWith("-") && a.length > 1;
const hasFlag = (args: string[], short: RegExp, long: string) =>
  args.some((a) => a === long || (/^-[a-zA-Z]+$/.test(a) && short.test(a)));

const DISKUTIL = /^(?:erasedisk|erasevolume|partitiondisk|reformat|secureerase|zerodisk|randomdisk)$/i;
const DISKUTIL_APFS = /^(?:deletecontainer|deletevolume|deletevolumegroup|erasevolume|deletesnapshot)$/i;
const FIND_FILTER =
  /^-(?:i?name|i?path|i?wholename|i?regex|empty|size|user|group|perm|newer\w*|[amcB](?:time|min|newer))$/;
const DOWNLOAD_THEN = /^\s*(?:\$\(|`|<\()\s*(?:curl|wget)\b/;

function checkArgv(argv: string[], ctx: Context): Hit | null {
  const name = commandName(argv[0]);
  const args = argv.slice(1);
  const operands = args.filter((a) => !isFlag(a));
  const targets = (words: string[]) =>
    words.map((w) => resolvePath(w, ctx.cwd)).filter((t): t is Target => t !== null);

  switch (name) {
    case "rm":
    case "grm":
      if (
        hasFlag(args, /[rR]/, "--recursive") &&
        targets(operands).some((t) => isIrreplaceable(t, ctx.remote))
      ) {
        return hit("recursive-delete", "Recursive delete of root, a system folder, a home folder, or a whole disk.");
      }
      return null;

    case "find":
    case "gfind": {
      const firstTest = args.findIndex((a) => /^[-(!]/.test(a) && !/^-[HLPEXdsx]+$/.test(a));
      const roots = (firstTest < 0 ? args : args.slice(0, firstTest)).filter((a) => !isFlag(a));
      const exec = args.findIndex((a) => /^-(?:exec|execdir|ok|okdir)$/.test(a));
      const deletes = args.includes("-delete") || (exec >= 0 && commandName(args[exec + 1] ?? "") === "rm");
      if (
        deletes &&
        !args.some((a) => FIND_FILTER.test(a)) &&
        targets(roots.length ? roots : ["."]).some((t) => isIrreplaceable(t, ctx.remote))
      ) {
        return hit("find-delete", "Unfiltered find ... -delete over root, a system folder, or a home folder.");
      }
      return null;
    }

    case "chmod":
    case "chown":
    case "chgrp":
      if (
        hasFlag(args, /R/, "--recursive") &&
        targets(operands.slice(1)).some((t) => isSystemTree(t, ctx.remote))
      ) {
        return hit("recursive-chmod", "Recursive chmod/chown on a system path makes the OS unbootable.");
      }
      return null;

    case "dd":
      return args.some((a) => a.startsWith("of=") && RAW_DISK.test(a.slice(3)))
        ? hit("raw-disk-write", "dd writing to a physical disk device.")
        : null;

    case "tee":
    case "cp":
      return RAW_DISK.test(operands.at(-1) ?? "")
        ? hit("raw-disk-write", "Writing to a physical disk device.")
        : null;

    case "diskutil": {
      const [verb = "", sub = ""] = operands;
      return DISKUTIL.test(verb) || (/^(?:apfs|ap)$/i.test(verb) && DISKUTIL_APFS.test(sub))
        ? hit("diskutil-erase", "diskutil disk, volume or snapshot erasure.")
        : null;
    }

    case "tmutil":
      return /^(?:delete|disable|deletelocalsnapshots)$/i.test(args[0] ?? "")
        ? hit("tmutil-delete", "tmutil destroys Time Machine backups or local APFS snapshots (last-resort recovery).")
        : null;

    case "asr":
      return args[0] === "restore" ? hit("asr-restore", "asr restore overwrites a volume.") : null;

    case "hdiutil":
      return args[0] === "erase" || (args[0] === "create" && args[1] === "-fs")
        ? hit("hdiutil-erase", "hdiutil destructive form that can overwrite a volume.")
        : null;

    case "csrutil":
      return /^(?:disable|enable|clear|authenticated-root)$/.test(args[0] ?? "") && args[1] !== "status"
        ? hit("sip-toggle", "SIP toggle (only valid in Recovery; refused as a clear signal of intent).")
        : null;

    case "spctl":
      return args.some((a) => /^--(?:master|global)-disable$/.test(a))
        ? hit("gatekeeper-off", "Disables Gatekeeper system-wide.")
        : null;

    case "launchctl":
      return /^(?:bootout|unload)$/.test(args[0] ?? "") &&
        args.some((a) => /\/System\/Library\/Launch(?:Daemons|Agents)\//.test(a))
        ? hit("system-daemon-unload", "Unloading system LaunchDaemons/Agents breaks boot.")
        : null;

    default:
      return /^(?:newfs_|mkfs)/.test(name) && args.some((a) => a.startsWith("/dev/"))
        ? hit("make-filesystem", "Filesystem creation on a real device.")
        : null;
  }
}

function checkCommand(cmd: Command, later: Pipeline, ctx: Context): Hit | null {
  if (cmd.writesTo.some((w) => RAW_DISK.test(w))) {
    return hit("raw-disk-write", "Shell redirection to a physical disk device.");
  }
  for (const body of cmd.substitutions) {
    const inner = checkScript(body, { ...ctx, depth: ctx.depth + 1 });
    if (inner) return inner;
  }

  const argv = unwrap(cmd.argv);
  if (argv.length === 0) return null;
  const direct = checkArgv(argv, ctx);
  if (direct) return direct;

  const name = commandName(argv[0]);
  const args = argv.slice(1);
  const runsShell = SHELLS.has(name);

  const downloadToShell = hit("download-to-shell", "Running a downloaded script unseen (curl | sh and its variants).");
  if (/^(?:curl|wget)$/.test(name)) {
    const pipedToShell = later.some((c) => {
      const next = unwrap(c.argv);
      return next.length > 0 && SHELLS.has(commandName(next[0]));
    });
    if (pipedToShell) return downloadToShell;
  }
  if ((runsShell || /^(?:eval|source|\.)$/.test(name)) && args.some((a) => DOWNLOAD_THEN.test(a))) {
    return downloadToShell;
  }

  // Commands that carry another script.
  const scripts: { text: string; remote: boolean }[] = [];
  if (name === "eval") scripts.push({ text: args.join(" "), remote: ctx.remote });
  if (runsShell) {
    const script = inlineScript(args);
    if (script !== undefined) scripts.push({ text: script, remote: ctx.remote });
    else for (const text of cmd.stdin) scripts.push({ text, remote: ctx.remote });
  }
  if (name === "ssh") {
    let i = 0;
    while (i < args.length && args[i].startsWith("-")) i += SSH_VALUED.test(args[i]) ? 2 : 1;
    const remoteCommand = args.slice(i + 1).join(" ");
    scripts.push({ text: remoteCommand, remote: true });
    if (!remoteCommand || SHELLS.has(commandName(args[i + 1] ?? ""))) {
      for (const text of cmd.stdin) scripts.push({ text, remote: true });
    }
  }
  for (const { text, remote } of scripts) {
    const cwd = remote && !ctx.remote ? HOME : ctx.cwd; // ssh starts in the remote home
    const inner = checkScript(text, { cwd, remote, depth: ctx.depth + 1 });
    if (inner) return inner;
  }
  return null;
}

/** Follow `cd` so a later `rm -rf *` is judged against the right directory. */
function followCd(cmd: Command, cwd: string | null): string | null {
  const argv = unwrap(cmd.argv);
  if (argv[0] !== "cd" && argv[0] !== "pushd") return cwd;
  const target = argv.slice(1).find((a) => !isFlag(a)) ?? "~";
  if (target === "-" || /[$`*?]/.test(target.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, ""))) return null;
  return resolvePath(target, cwd)?.path ?? null;
}

function checkScript(script: string, start: Context): Hit | null {
  if (start.depth > MAX_DEPTH) return null;
  const ctx = { ...start };
  for (const pipeline of parseShell(script)) {
    for (const [i, cmd] of pipeline.entries()) {
      const found = checkCommand(cmd, pipeline.slice(i + 1), ctx);
      if (found) return found;
    }
    if (pipeline.length === 1) ctx.cwd = followCd(pipeline[0], ctx.cwd);
  }
  return null;
}

// ----------------------------------------------------------- public API

const FORK_BOMB = /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;

/** Blank the contents of quoted regions, for the regex-based checks. */
const stripQuoted = (s: string) => s.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'[^']*'/g, "''");

export function checkDenylist(
  command: string,
  extraPatterns: RegExp[] = [],
  options: DenylistOptions = {},
): DenylistMatch | null {
  const unquoted = stripQuoted(command);
  const found =
    (FORK_BOMB.test(unquoted) ? hit("fork-bomb", "Fork bomb.") : null) ??
    checkScript(command, { cwd: options.cwd ?? null, remote: false, depth: 0 });
  if (found) return { ...found, matchedSegment: command.slice(0, 300) };

  // User-supplied patterns see the text with quoted parts blanked, whitespace collapsed.
  const flat = unquoted.replace(/\s+/g, " ").trim();
  for (const p of extraPatterns) {
    if (p.test(flat)) {
      return {
        pattern: p.source,
        description: "User-supplied additional denylist pattern.",
        matchedSegment: flat.slice(0, 300),
      };
    }
  }
  return null;
}

/** Parse additional patterns from CLI/user_config strings. Bad regexes are skipped with a warning. */
export function parseExtraPatterns(raw: string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const r of raw) {
    if (!r || r.trim().length === 0) continue;
    try {
      out.push(new RegExp(r));
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[denylist] skipping invalid regex: ${r} -> ${(err as Error).message}`);
    }
  }
  return out;
}
