# zsh-mcp

An MCP server that runs commands in a real interactive login zsh on macOS.

A solution I use because there doesn't seem to be any other super-solution out there.

Most terminal MCP servers spawn `/bin/sh`, so none of your aliases, shell
functions, or lazy-loaded version managers exist. This one spawns
`/bin/zsh -l -i -c`, so `.zprofile` and `.zshrc` both source and commands
behave the way they do in a real terminal tab. That costs roughly 50-200 ms
per call.

macOS only. Requires Node 20+.

## Install

```sh
npm install
npm run build
```

Register it in `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "zsh": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/absolute/path/to/zsh-mcp/dist/index.js"]
    }
  }
}
```

Use an absolute path to a specific `node` rather than bare `node`, so an nvm
version switch cannot break the server. Claude Desktop only re-reads this file
and reloads MCP servers on app launch, so quit and relaunch after any change,
including a rebuild of `dist/`.

## Tools

`execute_command(command, cwd?, timeout_ms?, env?)` runs a command and returns
stdout, stderr, exit code, duration, and how it terminated. `cwd` defaults to
`$HOME`. Timeout defaults to 300 s and is capped at 3600 s — long by the
standards of most servers, which is deliberate: sysadmin work needs it.

`get_environment()` reports the resolved shell environment — PATH entries,
alias and function counts, whether the login and interactive flags are set.
Written for answering "why didn't my alias work" in one call.

`get_platform_info()` reports macOS version, CPU architecture, available
shells, and the Homebrew prefix, for code that has to reason about Apple
Silicon versus Intel paths.

## Behavior worth knowing

**Permissive by default.** There is a small denylist of catastrophic
operations — deleting root or a system root, `dd` to a raw disk device,
erasing Time Machine backups, disabling SIP or Gatekeeper, `curl | sh` — and
nothing else is blocked. Ordinary destructive work you might actually mean,
like `rm -rf node_modules`, `git reset --hard`, or `docker system prune -af`,
runs without prompting.

That is a deliberate trade. Claude Desktop's "Always allow" does not persist
across conversations, so an approval-based design means re-approving in every
new conversation, and approval fatigue makes people stop reading the prompts.
The denylist is an accident-prevention backstop, not a security boundary — a
determined bypass is easy, and it is not trying to stop one.

There is no force flag. A blocked command has to be reworded, or run by hand
in a terminal. Extra patterns can be added with repeated
`--denylist-add <regex>` arguments.

**Process groups.** Children are spawned detached, so a timeout kills the
whole process tree rather than orphaning grandchildren of a pipeline.
Timeouts escalate SIGTERM, then SIGKILL two seconds later.

**Output.** stdout and stderr are captured separately, each capped at a 64 KB
tail. On truncation the full output spills to `/tmp/mcp-zsh-<uuid>.log` and
the result carries the path.

**Exit codes.** A non-zero exit is an outcome, not a server error. Blocked
commands exit 126 with `terminated_by: "denied"`.

## Tests

```sh
npm run build && node smoke.mjs && node mcp-smoke.mjs
```

`smoke.mjs` covers the denylist and the exec wrapper; `mcp-smoke.mjs` drives
the server over stdio the way a client would. Both are hand-rolled scripts
with a homegrown pass/fail counter — adequate, not a real test runner. See
`docs/HANDOFF.md` for that and other known gaps.

## Status

Version 0.1.0, in daily use, single-user. Not packaged, not published, no
release process. Treat it as a working tool rather than a finished product.
