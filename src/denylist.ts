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
 * Anti-bypass hygiene: canonicalize argv[0] and split on shell operators
 * before regex match. CVE-2024-6091 (AutoGPT) was bypassed by `/bin/./rm`.
 *
 * Two matching passes, each over the whole command plus every segment:
 *
 *   Pass 1 blanks the contents of quoted regions and runs the full ruleset.
 *     A command that merely mentions a dangerous string inside quotes -- a
 *     git commit message, a heredoc, an echo -- no longer trips the list.
 *
 *   Pass 2 removes only the quote delimiters, keeps their contents, and runs
 *     the `rawPattern` subset: the handful of rules where a quoted target is
 *     still unacceptable. Those patterns are anchored to the start of a
 *     command, so `rm -rf "/"` is blocked while `git commit -m "rm -rf /"`
 *     is not -- the discriminator is whether the dangerous text IS the
 *     command or merely an argument to some other one.
 *
 * Whole-command candidates exist because some patterns (curl|sh, fork bomb)
 * intentionally span shell operators; per-segment candidates exist because a
 * harmless prefix (`echo ok; rm -rf /`) must not hide the dangerous tail.
 */

export interface DenylistMatch {
  pattern: string;
  description: string;
  matchedSegment: string;
}

interface Rule {
  /** Matched against text whose quoted regions have been blanked. */
  pattern: RegExp;
  description: string;
  /**
   * Optional "never, ever" variant, matched against text with quote
   * delimiters removed but their contents intact. Anchor these to the start
   * of a command (CMD_START) or a quoted mention of the pattern in someone
   * else's argument list will match.
   */
  rawPattern?: RegExp;
}

/** A single flag token, long or short, including a bare `--` terminator. */
const FLAG = String.raw`(?:--[a-z][a-z0-9-]*|--|-[a-zA-Z]+)`;

/**
 * One or more flag tokens, at least one of which requests recursion.
 *
 * `f` is deliberately NOT treated as recursion. Force-deleting a single file
 * under a system path is not the catastrophe this list exists to prevent --
 * SIP is the real boundary there -- and treating it as one blocked every
 * `rm -f` on an absolute path.
 */
function flagsRequiring(recursiveFlag: string): string {
  return String.raw`(?:${FLAG}\s+)*${recursiveFlag}\s+(?:${FLAG}\s+)*`;
}

const RM_FLAGS = flagsRequiring(String.raw`(?:--recursive|-[a-zA-Z]*[rR][a-zA-Z]*)`);
const CHMOD_FLAGS = flagsRequiring(String.raw`(?:--recursive|-[a-zA-Z]*R[a-zA-Z]*)`);

/**
 * Root itself, or a system root.
 *
 * Every branch is guarded so it matches a whole path component. The bare-root
 * branch in particular must be `/` followed by whitespace or end-of-string;
 * an unguarded `\/` matches every absolute path there is.
 *
 * `/private` carves out the scratch subtrees -- `/tmp` is a symlink to
 * `/private/tmp`, and `/private/var/folders` holds per-user temp dirs.
 * Deleting the whole of `/private/tmp` is still blocked; deleting inside it
 * is routine.
 */
const PRIVATE = String.raw`\/private(?!\/(?:tmp|var\/folders|var\/tmp)\/)`;
const SYSTEM_ROOT = String.raw`(?:\/(?:\s|$)|\/\*|\/(?:System|Library|usr|bin|sbin)(?:\/|\s|$)|${PRIVATE}(?:\/|\s|$))`;

/** `~`, `$HOME`, `${HOME}`, or `/Users/<name>` -- home itself, not paths inside it. */
const HOME_ITSELF = String.raw`(?:~|\$\{?HOME\}?|\/Users\/[^/\s]+)\/?\s*$`;

/** Optional `sudo`, `VAR=value`, and leading-path decoration before a binary name. */
const CMD_START = String.raw`^(?:sudo\s+(?:-\S+\s+)*)?(?:[A-Za-z_]\w*=\S*\s+)*(?:\S*\/)?`;

const RULES: Rule[] = [
  {
    pattern: new RegExp(String.raw`\brm\s+${RM_FLAGS}${SYSTEM_ROOT}`),
    rawPattern: new RegExp(CMD_START + String.raw`rm\s+${RM_FLAGS}${SYSTEM_ROOT}`),
    description: "Recursive delete of root or system roots (SIP doesn't cover all of these).",
  },
  {
    // Block `rm -rf ~`, `rm -rf ~/`, `rm -rf $HOME`, `rm -rf /Users/foo`.
    // Allow `rm -rf ~/Projects/...` -- anything inside home is the user's call.
    pattern: new RegExp(String.raw`\brm\s+${RM_FLAGS}${HOME_ITSELF}`),
    rawPattern: new RegExp(CMD_START + String.raw`rm\s+${RM_FLAGS}${HOME_ITSELF}`),
    description: "Recursive delete of $HOME itself (recursive deletes inside home are fine).",
  },
  {
    pattern: /\bdd\b[^\n]*\bof=\s*\/dev\/r?disk\d/,
    rawPattern: new RegExp(CMD_START + String.raw`dd\b[^\n]*\bof=\s*\/dev\/r?disk\d`),
    description: "dd raw-write to a physical disk device.",
  },
  {
    pattern: />\s*\/dev\/r?disk\d/,
    description: "Shell redirection to a physical disk device.",
  },
  {
    pattern: /\b(newfs_apfs|newfs_hfs|newfs_msdos|newfs_exfat|mkfs(\.\w+)?)\b[^\n]*\/dev\//,
    description: "Filesystem creation on a real device.",
  },
  {
    pattern: /\bdiskutil\s+(eraseDisk|eraseVolume|partitionDisk|reformat|secureErase|zeroDisk)\b/,
    description: "diskutil disk-erasure operation.",
  },
  {
    pattern: /\btmutil\s+(delete|disable|deletelocalsnapshots)\b/,
    description: "tmutil destroys Time Machine backups or local APFS snapshots (last-resort recovery).",
  },
  {
    pattern: /\b(asr\s+restore|hdiutil\s+(erase|create\s+-fs))\b/,
    description: "asr/hdiutil destructive forms that overwrite mounted volumes.",
  },
  {
    pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    description: "Fork bomb.",
  },
  {
    pattern: new RegExp(String.raw`\b(?:chmod|chown)\s+${CHMOD_FLAGS}[^\n]*\s+${SYSTEM_ROOT}`),
    description: "Recursive chmod/chown rooted at system path — makes the OS unbootable.",
  },
  {
    pattern: /\bcsrutil\s+(disable|enable|clear)\b/,
    description: "SIP toggle (only valid in Recovery; refuse as a clear signal of intent).",
  },
  {
    pattern: /\bspctl\s+--master-disable\b/,
    description: "Disables Gatekeeper system-wide.",
  },
  {
    pattern: /\blaunchctl\s+(bootout|unload)\s+[^\n]*\/System\/Library\/(LaunchDaemons|LaunchAgents)\//,
    description: "Unloading system LaunchDaemons/Agents — boot breakage.",
  },
  {
    pattern: /\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(ba)?sh\b/,
    description: "curl | sh / wget | sh supply-chain footgun.",
  },
];

/**
 * Split a command line into segments on shell control operators.
 * Naive splitter — does NOT respect quoting. That's intentional and OK here:
 * we'd rather over-segment (more chances to catch) than under-segment.
 */
function splitSegments(command: string): string[] {
  return command
    .split(/(?:;|&&|\|\||\|)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Canonicalize before matching.
 * - Collapse repeated whitespace.
 * - Resolve trivial path obfuscations like `/bin/./rm` -> `/bin/rm`,
 *   `bin//rm` -> `bin/rm`. Full symlink resolution is out of scope —
 *   we'd need filesystem access. This catches the CVE-2024-6091 class
 *   without false positives.
 */
function canonicalize(s: string): string {
  return s
    .replace(/\/\.\//g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Blank the contents of quoted regions, keeping the delimiters so token
 * structure survives. Over-stripping on unbalanced quotes is acceptable:
 * it can only make pass 1 more permissive, and pass 2 backstops the rules
 * where that would matter.
 */
function stripQuotedRegions(s: string): string {
  return s.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'[^']*'/g, "''");
}

/** Remove quote delimiters, keep their contents. */
function removeQuoteDelimiters(s: string): string {
  return s.replace(/['"]/g, "");
}

export function checkDenylist(
  command: string,
  extraPatterns: RegExp[] = [],
): DenylistMatch | null {
  const allRules: Rule[] = [
    ...RULES,
    ...extraPatterns.map((p) => ({
      pattern: p,
      description: "User-supplied additional denylist pattern.",
    })),
  ];

  const segments = [command, ...splitSegments(command)];

  const hit = (rule: Rule, pattern: RegExp, candidate: string): DenylistMatch => ({
    pattern: pattern.source,
    description: rule.description,
    matchedSegment: candidate,
  });

  // Pass 1 — full ruleset, quoted contents blanked out.
  for (const segment of segments) {
    const candidate = stripQuotedRegions(canonicalize(segment));
    for (const rule of allRules) {
      if (rule.pattern.test(candidate)) return hit(rule, rule.pattern, candidate);
    }
  }

  // Pass 2 — "never, ever" subset, quote delimiters removed but contents kept.
  for (const segment of segments) {
    const candidate = removeQuoteDelimiters(canonicalize(segment));
    for (const rule of allRules) {
      if (rule.rawPattern && rule.rawPattern.test(candidate)) {
        return hit(rule, rule.rawPattern, candidate);
      }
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
