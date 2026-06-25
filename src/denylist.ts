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
 * Two-pass matching: we check both the WHOLE canonicalized command AND
 * each segment, because some patterns (curl|sh, fork bomb) intentionally
 * span shell operators and would be destroyed by segment-splitting.
 */

export interface DenylistMatch {
  pattern: string;
  description: string;
  matchedSegment: string;
}

interface Rule {
  pattern: RegExp;
  description: string;
}

const RULES: Rule[] = [
  {
    pattern: /\brm\s+(-[a-zA-Z]*[rRf]+[a-zA-Z]*\s+)+(\/|\/\*|\/System(\/|$)|\/Library(\/|$)|\/usr(\/|$)|\/bin(\/|$)|\/sbin(\/|$)|\/private(\/|$))/,
    description: "Recursive delete of root or system roots (SIP doesn't cover all of these).",
  },
  {
    // Block `rm -rf ~`, `rm -rf ~/`, `rm -rf $HOME`, `rm -rf $HOME/`, `rm -rf /Users/foo`, `rm -rf /Users/foo/`.
    // Allow `rm -rf ~/Projects/...` — anything inside home is the user's call.
    pattern: /\brm\s+(-[a-zA-Z]*[rRf]+[a-zA-Z]*\s+)+(~|\$HOME|\/Users\/[^/\s]+)\/?\s*$/,
    description: "Recursive delete of $HOME itself (recursive deletes inside home are fine).",
  },
  {
    pattern: /\bdd\b[^\n]*\bof=\s*\/dev\/r?disk\d/,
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
    pattern: /\b(chmod|chown)\s+(-[a-zA-Z]*R[a-zA-Z]*\s+)[^\n]*\s+(\/|\/System|\/Library|\/usr|\/bin|\/sbin|\/private)(\/|\s|$)/,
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
 * the regexes match keywords, not literal strings inside quotes, and we'd
 * rather over-segment (more chances to catch) than under-segment.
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

  // Two-pass: (1) the whole command, then (2) each segment.
  // (1) catches patterns that intentionally span shell operators
  //     (curl|sh pipelines, fork bombs).
  // (2) catches patterns that target an individual command and would
  //     be hidden if attackers prefix a harmless segment, e.g.
  //     `echo ok; rm -rf /`.
  const candidates: string[] = [canonicalize(command), ...splitSegments(command).map(canonicalize)];

  for (const candidate of candidates) {
    for (const rule of allRules) {
      if (rule.pattern.test(candidate)) {
        return {
          pattern: rule.pattern.source,
          description: rule.description,
          matchedSegment: candidate,
        };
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
