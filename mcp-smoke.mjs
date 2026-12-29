// MCP protocol test: drive the built server over stdio the way a client would.
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

let failed = 0;
const check = (label, ok) => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRunning = (seconds) => spawnSync("pgrep", ["-f", `^sleep ${seconds}$`]).status === 0;

async function connect() {
  const child = spawn(process.execPath, ["dist/index.js"], { stdio: ["pipe", "pipe", "ignore"] });
  const responses = new Map();
  let badLines = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined) responses.set(msg.id, msg);
    } catch {
      badLines++;
    }
  });
  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const request = async (id, method, params, ms = 15000) => {
    send({ id, method, params });
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) {
      if (responses.has(id)) return responses.get(id);
    }
    throw new Error(`no response to ${method}`);
  };
  const init = await request(1, "initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" },
  });
  send({ method: "notifications/initialized" });
  return { child, send, request, init, badLines: () => badLines };
}
const callArgs = (command) => ({ name: "execute_command", arguments: { command } });

console.log("== Protocol ==");
const a = await connect();
check("initialize", a.init.result?.serverInfo?.name === "zsh-mcp");
const tools = (await a.request(2, "tools/list", {})).result?.tools ?? [];
check("three tools listed", tools.length === 3);
check("execute_command is marked destructive",
  tools.find((t) => t.name === "execute_command")?.annotations?.destructiveHint === true);
const echo = (await a.request(3, "tools/call", callArgs("echo it-works"))).result;
check("execute_command runs", echo?.structuredContent?.stdout_tail?.includes("it-works") === true);
const env = (await a.request(4, "tools/call", { name: "get_environment", arguments: {} })).result;
check("get_environment returns valid JSON", (() => {
  try { return JSON.parse(env.content[0].text).interactive === true; } catch { return false; }
})());

console.log("== Cancel ==");
a.send({ id: 5, method: "tools/call", params: callArgs("sleep 41.41") });
await sleep(2500);
check("command is running", isRunning("41.41"));
a.send({ method: "notifications/cancelled", params: { requestId: 5 } });
await sleep(1000);
check("cancelling stops it", !isRunning("41.41"));
check("server is still up", a.child.exitCode === null);
check("nothing but JSON on stdout", a.badLines() === 0);

console.log("== Client disconnects ==");
a.send({ id: 6, method: "tools/call", params: callArgs("sleep 42.42") });
await sleep(2500);
check("command is running", isRunning("42.42"));
a.child.stdin.end();
await sleep(3500);
check("command is stopped", !isRunning("42.42"));
check("server exits", a.child.exitCode === 0);

a.child.kill("SIGKILL");
console.log(failed ? `\n${failed} FAILED` : "\nAll passed");
process.exit(failed ? 1 : 0);
