#!/usr/bin/env node
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.resolve(__dirname, "./taopulse-mcp.mjs");

const child = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "inherit"] });
let buf = "";
const pending = new Map();

child.stdout.on("data", (chunk) => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  }
});

let nextId = 1;
function rpc(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timeout: ${method}`)), 25000);
    pending.set(id, (msg) => {
      clearTimeout(t);
      resolve(msg);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function run() {
  const init = await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
  assert.equal(init.result.serverInfo.name, "taopulse-mcp");
  console.log("1. PASS initialize:", init.result.serverInfo.name);

  const list = await rpc("tools/list");
  assert.equal(list.result.tools.length, 5);
  console.log("2. PASS tools/list (5 tools):", list.result.tools.map((t) => t.name).join(", "));

  const health = await rpc("tools/call", { name: "bittensor_rpc_health_benchmark", arguments: {} });
  const hData = JSON.parse(health.result.content[0].text);
  assert.ok(hData.endpoints.find((e) => e.name === "finney" && e.ok && e.bestBlock > 9000000));
  console.log("3. PASS rpc_health_benchmark: finney block =", hData.endpoints[0].bestBlock, "peers =", hData.endpoints[0].peers);

  const econ = await rpc("tools/call", { name: "bittensor_network_economics", arguments: {} });
  const eData = JSON.parse(econ.result.content[0].text);
  assert.ok(eData.subnetLockCostTao > 0 && Number.isFinite(eData.nextSubnetToPrune));
  console.log("4. PASS network_economics: lockCost =", eData.subnetLockCostTao, "TAO | nextToPrune = SN" + eData.nextSubnetToPrune);

  const quote = await rpc("tools/call", { name: "bittensor_subnet_dtao_quote", arguments: { netuid: 64, tao_amount: 50 } });
  const qData = JSON.parse(quote.result.content[0].text);
  assert.ok(qData.selectedAlphaOut > 0 && qData.slippageCurve.length >= 5);
  console.log("5. PASS subnet_dtao_quote (SN64, 50 TAO): alphaOut =", qData.selectedAlphaOut, "priceTao =", qData.impliedAlphaPriceTao, "rtSpread =", qData.roundTripSpreadPct + "%");

  const pre = await rpc("tools/call", { name: "bittensor_extrinsic_preflight", arguments: { netuid: 1, tao_amount: 50, max_slippage_pct: 2.0 } });
  const pData = JSON.parse(pre.result.content[0].text);
  assert.ok(pData.verdict);
  console.log("6. PASS extrinsic_preflight (SN1, 50 TAO):", pData.verdict, "slippage =", pData.slippagePct + "%");

  console.log("\nALL 6/6 TAOPULSE LIVE BITTENSOR MAINNET TESTS PASSED!");
  child.kill();
}

run().catch((err) => {
  console.error("FAILED:", err);
  child.kill();
  process.exit(1);
});
