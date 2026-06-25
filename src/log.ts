/**
 * stderr-only logger.
 *
 * Stdout in a stdio MCP server is reserved exclusively for JSON-RPC framing.
 * Anything we write to stdout (including a stray console.log) will corrupt
 * the transport and surface in Claude Desktop as
 * "Server transport closed unexpectedly" / error -32000.
 *
 * Always log via these helpers. Captured by Claude Desktop into
 * ~/Library/Logs/Claude/mcp-server-<name>.log
 */

const isoNow = () => new Date().toISOString();

function emit(level: string, msg: string, meta?: Record<string, unknown>): void {
  const line =
    meta && Object.keys(meta).length > 0
      ? `${isoNow()} [${level}] ${msg} ${JSON.stringify(meta)}`
      : `${isoNow()} [${level}] ${msg}`;
  // eslint-disable-next-line no-console
  console.error(line);
}

export const log = {
  debug: (msg: string, meta?: Record<string, unknown>) => emit("DEBUG", msg, meta),
  info:  (msg: string, meta?: Record<string, unknown>) => emit("INFO",  msg, meta),
  warn:  (msg: string, meta?: Record<string, unknown>) => emit("WARN",  msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => emit("ERROR", msg, meta),
};
