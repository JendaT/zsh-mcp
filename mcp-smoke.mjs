// Minimal MCP protocol smoke test: spawn the server, send initialize + tools/list,
// confirm both come back without errors.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const child = spawn("node", ["dist/index.js"], { stdio: ["pipe", "pipe", "pipe"] });
child.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

const responses = new Map();
const rl = createInterface({ input: child.stdout });
rl.on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      responses.set(msg.id, msg);
    }
  } catch (e) {
    console.error("non-JSON line on stdout (BAD):", line);
  }
});

const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");
const waitFor = (id, ms = 5000) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const tick = () => {
    if (responses.has(id)) return resolve(responses.get(id));
    if (Date.now() - t0 > ms) return reject(new Error(`timeout waiting for response id ${id}`));
    setTimeout(tick, 20);
  };
  tick();
});

console.log("=> initialize");
send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0.0.1" } } });
const init = await waitFor(1);
console.log("<= initialize:", init.result ? "OK" : "ERROR", init.error ?? "");
console.log("   serverInfo:", JSON.stringify(init.result?.serverInfo));
console.log("   capabilities:", JSON.stringify(init.result?.capabilities));

send({ jsonrpc: "2.0", method: "notifications/initialized" });

console.log("\n=> tools/list");
send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
const list = await waitFor(2);
console.log("<= tools/list:", list.result ? "OK" : "ERROR");
for (const t of list.result?.tools ?? []) {
  console.log(`   • ${t.name} — ${t.title}`);
}

console.log("\n=> tools/call execute_command(echo)");
send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "execute_command", arguments: { command: "echo mcp_layer_works && which nas-cc 2>/dev/null || echo 'no alias'" } } });
const call = await waitFor(3, 15000);
console.log("<= tools/call:", call.result ? "OK" : "ERROR");
if (call.result) {
  const sc = call.result.structuredContent;
  console.log("   stdout:", JSON.stringify(sc?.stdout_tail?.trim?.()));
  console.log("   exit_code:", sc?.exit_code);
  console.log("   isError:", call.result.isError);
}

child.kill();
process.exit(0);
