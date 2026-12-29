# zsh-mcp — Handoff

**Project root:** `~/Projects/MCP/zsh-mcp/`
**Entry point:** `dist/index.js` (built from `src/`, `npm run build`)
**Registered in Claude Desktop as:** `zsh`
**Status:** v0.2.0; in daily use since 2026-06-25
**Handoff written:** 2026-08-22

---

## Update 2026-12-29: review and v0.2.0

Where this section and the rest of the document disagree, this section wins.

- **Denylist rewritten.** The regexes missed 21 of 21 realistic variants tried
  in the review: anything on a second line, a later argument (`rm -rf ./build /`),
  `~/*`, `ssh host '...'`, `diskutil apfs deleteContainer`. `src/shell-parse.ts`
  now splits a line into the commands it would start and `src/denylist.ts` judges
  each by name and arguments. This also settles Bug 3 below: a quoted mention is
  just an argument to another command.
- **A stopped command could run the next one.** Interactive zsh ignores SIGTERM,
  so on timeout `a; b` had `a` killed and `b` started, for up to 2 s. zsh itself
  is now killed first.
- **Background jobs** no longer hold up a call past its timeout.
- **Cancel and client disconnect** now stop the running command.
- **Output logs.** v0.1 wrote every command's output to a world-readable file in
  the temp folder and never deleted it. Now only truncated output is saved, in
  `~/Library/Caches/zsh-mcp/`, private and pruned after 7 days. Leftovers from
  v0.1 are removed at startup.
- **A missing `cwd`** returns a clear message instead of a bare `-1`.
- **Dependencies** updated. `npm audit` still reports zod 3 (needs the breaking
  upgrade to zod 4); input comes only from the local MCP client.

Still open: #2 (`.mcpb`), #3 (test runner), #4 (LICENSE; the README exists), #5
(research doc), #7 (load), zod 4. #6 (committer identity) is fixed.

---

## What this is

A permissive, zsh-first MCP server for macOS. Replaces a stale third-party
prototype (`weidwonder/terminal-mcp-server`, archived Sep 2025) that ran
`/bin/sh` — so none of the user's ~245 `.zshrc` aliases worked — and hung on
payloads over roughly 15 KB.

Core design decisions, all deliberate, all documented in
`docs/research-2026-05-05.md` (**not yet saved — see Open Issue #5**):

- Spawns `/bin/zsh -l -i -c <cmd>` so `.zprofile` + `.zshrc` both source.
  Aliases, functions, and lazy-loaders (nvm/bun/pnpm, `~/bin`) behave as in
  a real Warp tab. Costs ~50–200 ms per call. Non-negotiable requirement.
- `detached: true` (setsid) so `process.kill(-pid, SIG)` kills the whole
  process tree. Also avoids the Thorsten-Ball pgroup/Ctrl-C footgun.
- `TERM=dumb`, `PAGER=cat` to neuter pagers and tput.
- **Permissive by default.** A small catastrophic-only regex denylist, no
  whitelist, no approval queue. Rationale: Claude Desktop's "Always allow"
  does not persist across conversations (anthropics/claude-code#24433, still
  open), so whitelist UX means approving on every new conversation.
- Separated stdout/stderr, 64 KB tail cap each, spill to
  `/tmp/mcp-zsh-<uuid>.log` on truncation.
- Timeouts: 300 s default, 3600 s max. Sysadmin work needs this;
  most servers in the field default to 30–120 s.
- `console.error` only — stdout belongs to JSON-RPC framing.

## Layout

```
src/
  index.ts      MCP server, 3 tools, transport, signal cleanup
  exec.ts       spawn wrapper, pgroup mgmt, timeout escalation, denylist gate
  denylist.ts   14 catastrophic patterns, canonicalization, two-pass matching
  output.ts     streaming ring-buffer capture, byte caps, tmp spill
  log.ts        stderr-only logger
smoke.mjs       ad-hoc functional tests (26 assertions)
mcp-smoke.mjs   ad-hoc MCP protocol test (initialize / tools list / tools call)
```

Tools exposed: `execute_command`, `get_environment`, `get_platform_info`.

---

## RESOLVED — Issue #1, denylist false positives (2026-08-22)

Fixed on branch `fix/denylist-false-positives`. Bug 3 decided in favour of
**option B**. `smoke.mjs` now carries 57 assertions (was 26), all green,
including every row of the table below plus quoted-mention cases.

What shipped, and where it departs from the plan below:

- Bugs 1 and 2 fixed as proposed. The recursive-flag class and the
  system-root target list are now shared constants (`RM_FLAGS`,
  `CHMOD_FLAGS`, `SYSTEM_ROOT`) rather than being retyped per rule.
- Option B's "never, ever" patterns are **anchored to the start of a
  command** (`CMD_START`, which absorbs `sudo`, `VAR=x`, and a leading
  path). Anchoring is load-bearing, not decoration: re-checking raw text
  with unanchored patterns would have re-blocked the commit-message case
  that Bug 3 exists to unblock. The real discriminator is whether the
  dangerous text *is* the command or is an argument to some other one.
- The never-ever subset includes **home deletion** (rule 2), not just root
  and raw-disk as sketched below. `rm -rf "$HOME"` is a far more plausible
  accident than `rm -rf "/"` — quoting a variable is normal practice, and
  pass 1 blanks the quoted region.
- Rule 4 (`> /dev/diskN`) has no never-ever variant. A redirection does not
  start a segment, so it cannot be anchored, and an unanchored variant would
  reintroduce the quoted-mention false positive. Pass 1 only.

Re-audit of the other 12 rules found two more defects of the same family:

- **`/private` was over-broad.** `/tmp` is a symlink to `/private/tmp`, and
  `/private/var/folders` holds per-user temp dirs, so the branch blocked
  routine scratch cleanup. Now carves out `/tmp`, `/var/folders`, `/var/tmp`
  as subtrees; deleting the whole of `/private/tmp` is still blocked.
- **Rule 10 (chmod/chown) under-blocked.** Its flag group accepted exactly
  one token, so `chmod -v -R 777 /` slipped through. Now accepts a flag
  sequence containing at least one recursive flag. Rules 3–9 and 11–14 were
  audited and left unchanged.

Known and deliberate, not fixed: recursive delete anywhere under `/usr` is
blocked, `/usr/local` included. That is Homebrew's tree on Intel Macs. Left
as-is — this machine is Apple Silicon (`/opt/homebrew`), and single-file
force-delete under `/usr/local`, which is what the Docker Desktop workflow
actually needs, is now allowed by the Bug 2 fix.

Still outstanding from the definition of done: **rebuild deployed, but Claude
Desktop needs a full quit and relaunch to pick up the new `dist/`.**

The original report and analysis follow, unchanged, for context.

---

## OPEN ISSUE #1 — Denylist false positives (HIGH PRIORITY)

Reported from real use: "the recursive-delete pattern's first branch is a bare
slash, so it blocks any `rm -f` on an absolute path. It bit twice tonight."

Confirmed and larger than reported. **Any `rm` targeting an absolute path is
currently blocked.** Only tilde-relative and relative paths work.

### Empirical results (rule 1, `src/denylist.ts`)

| Command | Current | Should be |
|---|---|---|
| `rm -rf /` | BLOCKED | correct |
| `rm -rf / --no-preserve-root` | BLOCKED | correct |
| `rm -rf /*` | BLOCKED | correct |
| `rm -rf /System/Library/Foo` | BLOCKED | correct |
| `rm -f /tmp/foo.log` | BLOCKED | **false positive** |
| `rm -rf /Users/someone/Projects/x/dist` | BLOCKED | **false positive** |
| `rm -f /volume1/docker/test.txt` | BLOCKED | **false positive** |
| `rm -f /usr/local/bin/com.docker.cli` | BLOCKED | **false positive** |
| `rm -rf ~/Projects/MCP/zsh-mcp/dist` | allowed | correct |
| `rm -rf node_modules` | allowed | correct |

### Three distinct root causes

**Bug 1 — bare slash alternation branch.**
Rule 1's target group is `(\/|\/\*|\/System(\/|$)|...)`. The first branch is a
bare escaped slash, matching any absolute path. Was meant to catch root itself.

*Proposed fix:* require root to be the actual target, i.e. change the first
branch to `\/(\s|$)`. Keeps `rm -rf <root>` and `rm -rf <root> --no-preserve-root`;
releases `/tmp/foo`.

**Bug 2 — flag class treats `-f` as recursive.**
Rules 1 and 2 use `(-[a-zA-Z]*[rRf]+[a-zA-Z]*\s+)+`. The `f` in the character
class means a plain force-delete of a single file counts as "recursive", so
non-recursive single-file deletes hit the system-root branches. Compare rule 10
(chmod/chown), which correctly requires `R` only.

*Proposed fix:* `((-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\s+)+`.
Effect: single-file force-delete under a system path is allowed (SIP is the
real boundary for one file); recursive delete of a system root still blocked.
This also un-breaks the documented Docker Desktop prevention workflow, which
force-deletes individual symlinks under `/usr/local/bin/`.

**Bug 3 — quoted string literals match.**
The denylist matches raw command text, so any command that merely *mentions* a
dangerous pattern inside quotes is blocked. A git commit message referencing a
dangerous command is blocked. Writing this very handoff document required a
placeholder-plus-sed workaround, because a heredoc containing the example
commands above trips the denylist.

*Proposed fix (option A, simple):* strip quoted regions in `canonicalize()`
before matching. Opens a gap: a quoted root path would slip through. Judged
acceptable — the denylist is an accident-prevention backstop, not a security
boundary, and nobody accidentally quotes root.

*Proposed fix (option B, thorough):* match the quote-stripped version for the
full ruleset, then re-check the original against a narrow "never, ever" subset
(root deletion and raw-disk writes only). Closes the gap, more code.

**Decided 2026-08-22: option B.** See the resolution note above for how it was
implemented and where it differs from this sketch.

### Definition of done for this issue

- Rules 1 and 2 corrected per Bug 1 and Bug 2.
- Bug 3 addressed with the chosen option.
- All 10 rows of the table above added to `smoke.mjs` as regression cases,
  plus a case proving a commit message that mentions a dangerous command is
  no longer blocked.
- `npm run build && node smoke.mjs && node mcp-smoke.mjs` all green.
- Re-audit the remaining 12 rules for the same two classes of defect
  (bare-slash branches, over-broad flag classes). Rule 10's trailing
  `(\/|\s|$)` guard is the pattern to imitate.
- Commit. No config change needed; Claude Desktop picks up the rebuilt
  `dist/` on next app launch.

---

## Open issue #2 — `.mcpb` packaging (Phase 5, deferred)

Currently invoked as a raw `node dist/index.js` path in
`~/Library/Application Support/Claude/claude_desktop_config.json`.

Anthropic renamed `.dxt` to `.mcpb` in late 2025. Tooling is
`@anthropic-ai/mcpb` (`mcpb init/validate/pack/sign`). Target
`manifest_version: "0.3"`, `server.type: "node"`.

Worth doing for: one-click upgrades, and a `user_config.denylist_additions`
entry (`type: "string"`, `multiple: true`) that survives upgrades as long as
the manifest `name` stays constant. The server already accepts repeated
`--denylist-add <pattern>` argv flags for exactly this — see
`extractDenylistAdditions()` in `src/index.ts`. Untested end to end.

## Open issue #3 — no real test runner

`smoke.mjs` and `mcp-smoke.mjs` are hand-rolled scripts with a homegrown
pass/fail counter. Fine for a prototype, weak for regression safety —
especially now that the denylist has proven to need it. Consider `node:test`
or vitest.

## Open issue #4 — no README, no LICENSE

## Open issue #5 — research document never saved

The design research this project is based on lives in a Claude conversation,
not on disk. `docs/research-2026-05-05.md` is referenced throughout the source
comments but does not exist. The original save attempt is what killed the old
MCP server (payload too large), and it was deferred and then forgotten.
Recover it from the conversation history and commit it.

## Open issue #6 — git committer identity is a placeholder

Both existing commits are authored `Jenda <jenda@local>`. Fix before pushing
anywhere real.

## Open issue #7 — unverified under sustained load

Never tested for handle or memory leaks across a multi-hour session, or under
many rapid concurrent tool calls. No known problem; simply unmeasured.

---

## Not our bugs (user environment, cosmetic)

Every command emits two stderr lines. Both are the user's `.zshrc`, not the
server, and both are harmless — but they add noise to every single result.

1. `(anon):setopt:7: can't change option: monitor` — something in the rc calls
   `setopt monitor` unconditionally; zsh refuses in a non-tty subshell.
   Find it with a recursive grep for a setopt of monitor across `~/.zshrc`,
   `~/.zprofile`, `~/.zshenv`, `~/.oh-my-zsh`, `~/.config/zsh`.
   Guard it with an interactive test, or drop the line.
2. `gitstatus failed to initialize` — Powerlevel10k's gitstatusd daemon
   declining to start from a non-tty parent. Guard the p10k source line on
   `[[ -o interactive && -t 1 ]]`.

Fixing these would meaningfully clean up every tool result. Low risk, but it
touches the user's shell config — confirm before editing.

---

## Environment notes

- Node pinned to `/opt/homebrew/bin/node` in the Claude Desktop config,
  deliberately, so nvm version switches cannot break the server.
- Build with the project's own toolchain: `npx tsc`. Note that the ambient
  `node` on PATH may differ from the pinned one depending on nvm state.
- `grep` on this Mac is aliased to ripgrep. Use `/usr/bin/grep` for
  POSIX behaviour.
- Rollback of the config swap, if ever needed:
  `~/Library/Application Support/Claude/claude_desktop_config.json.bak-2026-06-25-zsh-mcp`
- The superseded prototype is still on disk at
  `~/Projects/Prototypes/terminal-mcp-server/`, unreferenced. Safe to delete
  once confidence in this server is settled.
- Claude Desktop only re-reads its config and reloads MCP servers on app
  launch. A rebuilt `dist/` requires a full quit and relaunch to take effect.
