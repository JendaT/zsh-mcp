#!/usr/bin/env node
/**
 * zsh-mcp — permissive zsh-first MCP server for macOS.
 *
 * Tools:
 *   execute_command(command, cwd?, timeout_ms?, env?)
 *   get_environment()
 *   get_platform_info()
 *
 * Transport: stdio (Claude Desktop / Claude Code / MCP Inspector).
 *
 * Logging: console.error only. stdout is reserved for JSON-RPC framing.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { hostname, userInfo, arch, release, type } from "node:os";
import { existsSync } from "node:fs";

import {
  execute,
  killAllLiveChildren,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
} from "./exec.js";
import { parseExtraPatterns } from "./denylist.js";
import { pruneOldLogs } from "./output.js";
import { log } from "./log.js";

const SERVER_NAME = "zsh-mcp";
const SERVER_VERSION = "0.2.0";

/**
 * Parse `--denylist-add <pattern>` flags from argv (supports multiple).
 * Used by .mcpb user_config expansion later.
 */
function extractDenylistAdditions(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--denylist-add" && i + 1 < argv.length) {
      out.push(argv[i + 1]);
      i++;
    }
  }
  return out;
}

async function main() {
  const extraPatternStrings = extractDenylistAdditions(process.argv.slice(2));
  const extraDenyPatterns = parseExtraPatterns(extraPatternStrings);
  if (extraDenyPatterns.length > 0) {
    log.info("loaded user denylist additions", { count: extraDenyPatterns.length });
  }

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, logging: {} } },
  );

  // ---------- execute_command ----------
  server.registerTool(
    "execute_command",
    {
      title: "Execute a zsh command",
      description:
        "Run a command in a real interactive login zsh (`/bin/zsh -l -i -c`), so " +
        "aliases, functions, and PATH from your ~/.zprofile and ~/.zshrc work. " +
        "Default timeout 300s, max 3600s. A small catastrophic-only denylist blocks " +
        "things like `rm -rf /`, `dd of=/dev/disk*`, and `csrutil disable`; everything " +
        "else (incl. `rm -rf node_modules`, `git reset --hard`) is allowed.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: {
        command: z.string().min(1).describe("The shell command to execute."),
        cwd: z.string().optional().describe("Working directory. Defaults to $HOME."),
        timeout_ms: z
          .number()
          .int()
          .min(1)
          .max(MAX_TIMEOUT_MS)
          .optional()
          .describe(`Timeout in ms. Default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS}.`),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe("Extra environment variables overlaid on the parent env."),
      },
    },
    async ({ command, cwd, timeout_ms, env }, { signal }) => {
      const result = await execute({
        command,
        cwd,
        timeoutMs: timeout_ms,
        env,
        extraDenyPatterns,
        signal,
      });

      const structured = {
        stdout_tail: result.stdoutTail,
        stderr_tail: result.stderrTail,
        exit_code: result.exitCode,
        duration_ms: result.durationMs,
        truncated: result.truncated,
        terminated_by: result.terminatedBy,
        full_log_path: result.fullLogPath,
        note: result.note,
      };

      // Mirror as JSON text in content[] because Claude Desktop does NOT
      // yet render structuredContent inline as of May 2026.
      return {
        content: [{ type: "text", text: JSON.stringify(structured, null, 2) }],
        structuredContent: structured,
        isError: result.exitCode !== 0,
      };
    },
  );

  // ---------- get_environment ----------
  server.registerTool(
    "get_environment",
    {
      title: "Inspect the server's shell environment",
      description:
        "Returns the resolved environment after .zshrc/.zprofile would source. " +
        "Useful for debugging 'why didn't my alias work' without running 5 separate commands.",
      annotations: { readOnlyHint: true },
      inputSchema: {},
    },
    async () => {
      const probe = await execute({
        command:
          // Print a compact JSON blob from inside the real interactive shell.
          `print -r -- "$( \
            print -r -- "{"; \
            print -r -- "  \\"shell\\": \\"$ZSH_NAME ($ZSH_VERSION)\\","; \
            print -r -- "  \\"login_shell\\": $([[ -o login ]] && echo true || echo false),"; \
            print -r -- "  \\"interactive\\": $([[ -o interactive ]] && echo true || echo false),"; \
            print -r -- "  \\"user\\": \\"$USER\\","; \
            print -r -- "  \\"home\\": \\"$HOME\\","; \
            print -r -- "  \\"cwd\\": \\"$PWD\\","; \
            print -r -- "  \\"path_entries\\": $(print -r -- $PATH | awk -F: '{printf "["; for(i=1;i<=NF;i++) printf "%s\\"%s\\"", (i>1?",":""), $i; print "]"}'),"; \
            print -r -- "  \\"alias_count\\": $(alias | wc -l | tr -d ' '),"; \
            print -r -- "  \\"function_count\\": $(typeset -f | grep -c '^[a-zA-Z_][a-zA-Z0-9_]* ()' )"; \
            print -r -- "}"; \
          )"`,
        timeoutMs: 10_000,
      });
      return {
        content: [{ type: "text", text: probe.stdoutTail.trim() || probe.stderrTail }],
        isError: probe.exitCode !== 0,
      };
    },
  );

  // ---------- get_platform_info ----------
  server.registerTool(
    "get_platform_info",
    {
      title: "Get macOS platform information",
      description:
        "Returns macOS version, CPU arch, available shells, and Homebrew prefix. " +
        "Useful when a tool needs to reason about Apple Silicon vs Intel paths.",
      annotations: { readOnlyHint: true },
      inputSchema: {},
    },
    async () => {
      const u = userInfo();
      const homebrewPrefix =
        existsSync("/opt/homebrew") ? "/opt/homebrew"
        : existsSync("/usr/local/Homebrew") ? "/usr/local"
        : null;

      const probe = await execute({
        command: "sw_vers -productVersion; sw_vers -buildVersion; sysctl -n machdep.cpu.brand_string 2>/dev/null || echo unknown; cat /etc/shells",
        timeoutMs: 5_000,
      });
      const lines = probe.stdoutTail.split("\n").map((s) => s.trim());
      const productVersion = lines[0] ?? "unknown";
      const buildVersion   = lines[1] ?? "unknown";
      const cpu            = lines[2] ?? "unknown";
      const shellsStart    = lines.findIndex((l) => l.startsWith("/")) ;
      const availableShells = shellsStart >= 0
        ? lines.slice(shellsStart).filter((l) => l.startsWith("/") && !l.startsWith("#"))
        : [];

      const info = {
        os: type(),
        kernel_release: release(),
        macos_product_version: productVersion,
        macos_build_version: buildVersion,
        arch: arch(),
        cpu_brand: cpu,
        hostname: hostname(),
        user: u.username,
        homebrew_prefix: homebrewPrefix,
        available_shells: availableShells,
        server_name: SERVER_NAME,
        server_version: SERVER_VERSION,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(info, null, 2) }],
        structuredContent: info,
      };
    },
  );

  // ---------- wire transport + cleanup ----------
  const transport = new StdioServerTransport();

  let shuttingDown = false;
  const shutDown = async (why: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`${why}; shutting down`);
    await killAllLiveChildren();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutDown("received SIGTERM"));
  process.on("SIGINT", () => void shutDown("received SIGINT"));
  // The SDK's stdio transport does not report a client that simply went away.
  process.stdin.on("end", () => void shutDown("client disconnected"));
  process.stdin.on("close", () => void shutDown("client disconnected"));

  void pruneOldLogs().then((removed) => {
    if (removed > 0) log.info("removed old output logs", { removed });
  });

  await server.connect(transport);
  log.info(`${SERVER_NAME} v${SERVER_VERSION} ready on stdio`);
}

main().catch((err) => {
  log.error("fatal startup error", { err: String(err), stack: (err as Error).stack });
  process.exit(1);
});
