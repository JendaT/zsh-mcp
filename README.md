# zsh-mcp

An MCP server that runs commands in a real interactive login zsh on macOS.

A solution I use because there doesn't seem to be any other super-solution out there.

Most terminal MCP servers spawn `/bin/sh`, so none of your aliases, shell
functions, or lazy-loaded version managers exist. This one spawns
`/bin/zsh -l -i -c`, so `.zprofile` and `.zshrc` both source and commands
behave the way they do in a real terminal tab. The cost is your shell's
startup time on every call.

macOS only. Requires Node 20+. Your terminal app doesn't matter, and neither
does your login shell, but aliases defined for bash or fish won't be loaded.

Návod k instalaci v češtině: [docs/INSTALACE.md](docs/INSTALACE.md)

## Before you install

**This gives Claude the same access to your Mac that you have in a terminal.**
There is no container and no folder limit: it can read, change and delete
anything your user account can, including SSH keys and mounted disks.

- **The approval prompt is the real protection.** Read each command, and don't
  choose "Always allow" for `execute_command`.
- **The denylist only catches accidents.** See [Denylist](#denylist).
- **Be careful when Claude is also reading web pages or email** in the same
  chat. Text in them can try to talk it into running something.

You may not need it. Claude Code already has its own shell tool. This server is
for giving regular Claude Desktop chats access to your Mac.

## Install

```sh
git clone https://github.com/JendaT/zsh-mcp.git ~/Projects/MCP/zsh-mcp
cd ~/Projects/MCP/zsh-mcp
npm ci
npm test
```

`npm test` builds the server and tests it, which takes under a minute. Then
print the entry for your machine:

```sh
printf '"zsh": { "command": "%s", "args": ["%s/dist/index.js"] }\n' "$(command -v node)" "$PWD"
```

In Claude Desktop, open Settings › Desktop app › **Manage** next to Extensions ›
Local MCP servers › **Edit config**. That shows
`~/Library/Application Support/Claude/claude_desktop_config.json`. Add the entry
inside `mcpServers`, keeping whatever else is in the file:

```json
{
  "mcpServers": {
    "zsh": {
      "command": "/opt/homebrew/bin/node",
      "args": ["/Users/you/Projects/MCP/zsh-mcp/dist/index.js"]
    }
  }
}
```

Use absolute paths. If `node` comes from nvm, prefer a fixed one such as
`/opt/homebrew/bin/node`, so switching versions can't break the server.

Quit Claude Desktop with ⌘Q and open it again; closing the window isn't enough.
Then ask Claude to "run `sw_vers` with the zsh tool".

**Update:** `git pull && npm ci && npm test`, then restart Claude Desktop.

**Remove:** delete the `zsh` entry from the config, restart, delete the folder.

## Tools

`execute_command(command, cwd?, timeout_ms?, env?)` runs a command and returns
stdout, stderr, exit code, duration, and how it terminated. `cwd` defaults to
`$HOME` and accepts `~`. Timeout defaults to 300 s and is capped at 3600 s —
long by the standards of most servers, which is deliberate: sysadmin work needs
it.

`get_environment()` reports the resolved shell environment — PATH entries,
alias and function counts, whether the login and interactive flags are set.
Written for answering "why didn't my alias work" in one call.

`get_platform_info()` reports macOS version, CPU architecture, available
shells, and the Homebrew prefix, for code that has to reason about Apple
Silicon versus Intel paths.

## Behavior worth knowing

### Denylist

Permissive by default. A small denylist blocks catastrophic operations, and
nothing else:

- recursive delete of root, a system folder, a home folder, `/Applications`, a
  whole mounted disk, or a Synology volume or shared folder
- writing to a raw disk, or erasing one with `diskutil`
- deleting Time Machine backups or APFS snapshots
- disabling SIP or Gatekeeper
- running a downloaded script unseen (`curl | sh` and its variants)

It looks at every command in a script, including those inside `sudo`,
`zsh -c '...'`, `ssh host '...'` and `$(...)`. Ordinary destructive work you
might actually mean, like `rm -rf node_modules`, `git reset --hard`, or
`docker system prune -af`, is not blocked.

**It is an accident-prevention backstop, not a security boundary.** Anything
that hides the command gets through: a script file, Python, or a variable that
turns out to be empty in `rm -rf "$DIR/"`.

There is no force flag. A blocked command has to be run by hand in a terminal.
Extra patterns can be added with repeated `--denylist-add <regex>` arguments.

### Stopping commands

A timeout, a cancelled call, or Claude Desktop quitting stops the command and
everything it started: SIGTERM first, SIGKILL two seconds later. Nothing later
in the same line gets to run.

### Background jobs

The call returns once the shell is done, even if a background job is still
running. Output from that point on is discarded, and the job may stop when the
server does. Redirect long-lived jobs: `nohup cmd > file.log 2>&1 &`.

### Output and logs

stdout and stderr are captured separately, each capped at a 64 KB tail. Only
when output is longer than that, the full text (up to 100 MB) goes to
`~/Library/Caches/zsh-mcp/`, readable only by you and deleted after a week. The
result carries the path.

Claude Desktop keeps the server's own log in
`~/Library/Logs/Claude/mcp-server-zsh.log`. It includes the first 200 characters
of every command, so avoid putting passwords on the command line.

### Exit codes

A non-zero exit is an outcome, not a server error. Blocked commands exit 126,
timeouts 124, cancelled ones 130, and a missing `cwd` 127; `terminated_by` says
which.

## Tests

```sh
npm test
```

`smoke.mjs` covers the denylist, the exec wrapper and output handling;
`mcp-smoke.mjs` drives the server over stdio the way a client would. Both are
hand-rolled scripts, not a real test runner. See `docs/HANDOFF.md` for design
background and known gaps.

## Status

Version 0.2.0, in daily use. Treat it as a working tool rather than a finished
product.
