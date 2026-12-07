#!/usr/bin/env node
/**
 * TaoPulse — Bittensor Subtensor Live Diagnostics, dTAO Swap Simulator & Stdio MCP Server
 * Protocol: Model Context Protocol (JSON-RPC 2.0 over stdio, 2024-11-05)
 * Zero npm dependencies (Node.js 20+ built-in fetch).
 * Directly queries Bittensor Finney Mainnet, Archive, and Testnet Substrate JSON-RPC
 * and decodes 48-byte SCALE SwapResult payloads natively in JavaScript.
 */

import readline from "node:readline";

export const ENDPOINTS = {
  finney: "https://entrypoint-finney.opentensor.ai:443",
  archive: "https://archive.chain.opentensor.ai:443",
  testnet: "https://test.finney.opentensor.ai:443"
};

const COINGECKO_TAO = "https://api.coingecko.com/api/v3/simple/price?ids=bittensor&vs_currencies=usd&include_24hr_change=true";
const RAO_PER_TAO = 1e9;

async function subtensorRpc(endpoint, method, params = []) {
  const t0 = Date.now();
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(12000)
  });
  const latencyMs = Date.now() - t0;
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(`${method} RPC error: ${json.error.message || JSON.stringify(json.error)}`);
  return { result: json.result, latencyMs };
}

/**
 * Decodes Subtensor 48-byte SCALE SwapResult (6 x little-endian u64 in RAO)
 * Field layout verified against live Finney swap_simSwapTaoForAlpha / swap_simSwapAlphaForTao:
 * [0] amount_in_net (RAO), [1] amount_out (RAO), [2] tao_fee (RAO),
 * [3] alpha_fee (RAO), [4] slippage_tao (RAO), [5] slippage_alpha (RAO)
 */
export function decodeSwapResult(byteArr) {
  if (!Array.isArray(byteArr) || byteArr.length < 48) {
    throw new Error(`Unexpected SwapResult payload length: ${byteArr?.length}`);
  }
  const buf = Buffer.from(byteArr);
  const readTao = (offset) => Number(buf.readBigUInt64LE(offset)) / RAO_PER_TAO;
  return {
    taoAmount: readTao(0),
    alphaAmount: readTao(8),
    taoFee: readTao(16),
    alphaFee: readTao(24),
    slippageTao: readTao(32),
    slippageAlpha: readTao(40)
  };
}

async function fetchTaoPriceUsd() {
  try {
    const r = await fetch(COINGECKO_TAO, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return { usd: null, change24h: null };
    const j = await r.json();
    return {
      usd: j?.bittensor?.usd ?? null,
      change24h: j?.bittensor?.usd_24h_change ?? null
    };
  } catch {
    return { usd: null, change24h: null };
  }
}

export async function runRpcHealthBenchmark() {
  const entries = await Promise.all(
    Object.entries(ENDPOINTS).map(async ([name, url]) => {
      try {
        const [hdr, finHash, health, ver] = await Promise.all([
          subtensorRpc(url, "chain_getHeader", []),
          subtensorRpc(url, "chain_getFinalizedHead", []),
          subtensorRpc(url, "system_health", []),
          subtensorRpc(url, "state_getRuntimeVersion", [])
        ]);
        const bestBlock = parseInt(hdr.result?.number || "0x0", 16);
        let finalizedBlock = null;
        try {
          const fh = await subtensorRpc(url, "chain_getHeader", [finHash.result]);
          finalizedBlock = parseInt(fh.result?.number || "0x0", 16);
        } catch {}
        return {
          name,
          url,
          ok: true,
          latencyMs: hdr.latencyMs,
          bestBlock,
          finalizedBlock,
          finalityLag: finalizedBlock !== null ? Math.max(0, bestBlock - finalizedBlock) : null,
          peers: health.result?.peers ?? null,
          isSyncing: health.result?.isSyncing ?? null,
          specVersion: ver.result?.specVersion ?? null
        };
      } catch (err) {
        return { name, url, ok: false, error: err.message };
      }
    })
  );
  return {
    checkedAt: new Date().toISOString(),
    endpoints: entries
  };
}

export async function runNetworkEconomics() {
  const [taoSpot, lockRes, pruneRes, hdrRes] = await Promise.all([
    fetchTaoPriceUsd(),
    subtensorRpc(ENDPOINTS.finney, "subnetInfo_getLockCost", []),
    subtensorRpc(ENDPOINTS.finney, "subnetInfo_getSubnetToPrune", []),
    subtensorRpc(ENDPOINTS.finney, "chain_getHeader", [])
  ]);
  const lockCostTao = Number(lockRes.result || 0) / RAO_PER_TAO;
  return {
    checkedAt: new Date().toISOString(),
    finneyBlock: parseInt(hdrRes.result?.number || "0x0", 16),
    taoUsd: taoSpot.usd,
    taoChange24hPct: taoSpot.change24h !== null ? Number(taoSpot.change24h.toFixed(2)) : null,
    subnetLockCostTao: Number(lockCostTao.toFixed(4)),
    subnetLockCostUsd: taoSpot.usd ? Number((lockCostTao * taoSpot.usd).toFixed(2)) : null,
    nextSubnetToPrune: Number(pruneRes.result),
    rpcLatencyMs: lockRes.latencyMs
  };
}

export async function runSubnetDtaoQuote({ netuid = 1, tao_amount = 10 } = {}) {
  const id = Math.max(1, Math.min(256, Number(netuid) || 1));
  const tao = Math.max(0.1, Number(tao_amount) || 10);
  const sizes = [1, 10, 50, 250, 1000];
  if (!sizes.includes(tao)) sizes.push(tao);
  sizes.sort((a, b) => a - b);

  const [taoSpot, pruneRes, ...quotes] = await Promise.all([
    fetchTaoPriceUsd(),
    subtensorRpc(ENDPOINTS.finney, "subnetInfo_getSubnetToPrune", []),
    ...sizes.map((s) =>
      subtensorRpc(ENDPOINTS.finney, "swap_simSwapTaoForAlpha", [id, Math.round(s * RAO_PER_TAO)]).then((r) => ({
        taoIn: s,
        latencyMs: r.latencyMs,
        ...decodeSwapResult(r.result)
      }))
    )
  ]);

  const target = quotes.find((q) => q.taoIn === tao) || quotes[0];
  // Simulate immediate round-trip Alpha -> TAO (in SwapResult, u64[0] is always TAO, u64[1] is always Alpha)
  const roundTripRaw = await subtensorRpc(ENDPOINTS.finney, "swap_simSwapAlphaForTao", [
    id,
    Math.max(1, Math.round(target.alphaAmount * RAO_PER_TAO))
  ]);
  const roundTrip = decodeSwapResult(roundTripRaw.result);
  const roundTripLossPct = tao > 0 ? Number((((tao - roundTrip.taoAmount) / tao) * 100).toFixed(3)) : 0;

  const spotQuote = quotes[0];
  const impliedAlphaPriceTao = spotQuote.alphaAmount > 0 ? spotQuote.taoAmount / spotQuote.alphaAmount : 0;
  const impliedAlphaPriceUsd = taoSpot.usd ? impliedAlphaPriceTao * taoSpot.usd : null;

  const curve = quotes.map((q) => {
    const slipPct = q.alphaAmount + q.slippageAlpha > 0 ? (q.slippageAlpha / (q.alphaAmount + q.slippageAlpha)) * 100 : 0;
    return {
      taoIn: q.taoIn,
      usdIn: taoSpot.usd ? Number((q.taoIn * taoSpot.usd).toFixed(2)) : null,
      alphaOut: Number(q.alphaAmount.toFixed(4)),
      taoFee: Number(q.taoFee.toFixed(6)),
      slippageAlpha: Number(q.slippageAlpha.toFixed(4)),
      slippagePct: Number(slipPct.toFixed(3))
    };
  });

  const isPruneTarget = Number(pruneRes.result) === id;
  return {
    checkedAt: new Date().toISOString(),
    netuid: id,
    taoUsd: taoSpot.usd,
    impliedAlphaPriceTao: Number(impliedAlphaPriceTao.toFixed(6)),
    impliedAlphaPriceUsd: impliedAlphaPriceUsd !== null ? Number(impliedAlphaPriceUsd.toFixed(4)) : null,
    selectedTaoIn: tao,
    selectedAlphaOut: Number(target.alphaAmount.toFixed(4)),
    roundTripTaoBack: Number(roundTrip.taoAmount.toFixed(4)),
    roundTripSpreadPct: roundTripLossPct,
    isNextToPrune: isPruneTarget,
    nextSubnetToPrune: Number(pruneRes.result),
    slippageCurve: curve
  };
}

export async function runCompareSubnets({ netuids = [1, 4, 8, 9, 18, 19, 51, 56, 64], tao_amount = 50 } = {}) {
  const list = (Array.isArray(netuids) ? netuids : [1, 4, 8, 19, 64]).slice(0, 12).map((n) => Number(n));
  const tao = Math.max(1, Number(tao_amount) || 50);
  const [taoSpot, pruneRes] = await Promise.all([
    fetchTaoPriceUsd(),
    subtensorRpc(ENDPOINTS.finney, "subnetInfo_getSubnetToPrune", [])
  ]);
  const pruneId = Number(pruneRes.result);

  const rows = await Promise.all(
    list.map(async (id) => {
      try {
        const [q1, qN] = await Promise.all([
          subtensorRpc(ENDPOINTS.finney, "swap_simSwapTaoForAlpha", [id, RAO_PER_TAO]),
          subtensorRpc(ENDPOINTS.finney, "swap_simSwapTaoForAlpha", [id, Math.round(tao * RAO_PER_TAO)])
        ]);
        const d1 = decodeSwapResult(q1.result);
        const dN = decodeSwapResult(qN.result);
        const priceTao = d1.alphaAmount > 0 ? d1.taoAmount / d1.alphaAmount : 0;
        const slipPct = dN.alphaAmount + dN.slippageAlpha > 0 ? (dN.slippageAlpha / (dN.alphaAmount + dN.slippageAlpha)) * 100 : 100;
        return {
          netuid: id,
          ok: true,
          alphaPriceTao: Number(priceTao.toFixed(6)),
          alphaPriceUsd: taoSpot.usd ? Number((priceTao * taoSpot.usd).toFixed(4)) : null,
          alphaOutForTrade: Number(dN.alphaAmount.toFixed(2)),
          slippagePctAtTrade: Number(slipPct.toFixed(3)),
          pruneRisk: id === pruneId
        };
      } catch (err) {
        return { netuid: id, ok: false, error: err.message };
      }
    })
  );
  rows.sort((a, b) => (a.slippagePctAtTrade ?? 999) - (b.slippagePctAtTrade ?? 999));
  return {
    checkedAt: new Date().toISOString(),
    tradeTao: tao,
    taoUsd: taoSpot.usd,
    nextSubnetToPrune: pruneId,
    subnets: rows
  };
}

export async function runPreflightCheck({ netuid = 1, tao_amount = 50, max_slippage_pct = 2.0 } = {}) {
  const [health, quote] = await Promise.all([
    runRpcHealthBenchmark(),
    runSubnetDtaoQuote({ netuid, tao_amount })
  ]);
  const finney = health.endpoints.find((e) => e.name === "finney");
  const targetRow = quote.slippageCurve.find((c) => c.taoIn === quote.selectedTaoIn) || quote.slippageCurve[0];
  const flags = [];
  if (!finney?.ok || finney.isSyncing) flags.push("CRITICAL: Finney RPC unhealthy or syncing");
  if ((finney?.finalityLag ?? 0) > 10) flags.push(`WARN: Elevated finality lag (${finney.finalityLag} blocks)`);
  if (quote.isNextToPrune) flags.push(`CRITICAL: Subnet ${quote.netuid} is currently next in line for pruning!`);
  if (targetRow.slippagePct > max_slippage_pct) {
    flags.push(`HIGH RISK: ${tao_amount} TAO slippage (${targetRow.slippagePct}%) exceeds policy limit (${max_slippage_pct}%)`);
  }
  if (quote.roundTripSpreadPct > max_slippage_pct * 2.5) {
    flags.push(`WARN: High round-trip spread (${quote.roundTripSpreadPct}%)`);
  }

  return {
    checkedAt: new Date().toISOString(),
    verdict: flags.some((f) => f.startsWith("CRITICAL") || f.startsWith("HIGH RISK")) ? "BLOCK / HIGH RISK" : flags.length ? "CAUTION" : "PASS / SAFE TO EXECUTE",
    netuid: quote.netuid,
    taoAmount: quote.selectedTaoIn,
    slippagePct: targetRow.slippagePct,
    roundTripSpreadPct: quote.roundTripSpreadPct,
    finneyBlock: finney?.bestBlock ?? null,
    finalityLag: finney?.finalityLag ?? null,
    flags
  };
}

const TOOLS = [
  {
    name: "bittensor_rpc_health_benchmark",
    description: "Benchmark Bittensor Finney Mainnet, Archive, and Testnet Subtensor RPC nodes (block height, finality lag, peers, spec version, latency).",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "bittensor_network_economics",
    description: "Fetch live Bittensor subnet registration lock cost (RAO/TAO/USD), next subnet scheduled for pruning, Finney block height, and TAO/USD spot.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "bittensor_subnet_dtao_quote",
    description: "Simulate on-chain Subtensor dTAO swaps (TAO->Alpha & round-trip Alpha->TAO) for a subnet, returning exact implied Alpha price, fees, and multi-size slippage curve.",
    inputSchema: {
      type: "object",
      properties: {
        netuid: { type: "number", description: "Bittensor subnet netuid (e.g. 1, 8, 19, 64)" },
        tao_amount: { type: "number", description: "TAO swap size to simulate (default 10)" }
      },
      required: ["netuid"]
    }
  },
  {
    name: "bittensor_compare_subnets",
    description: "Compare live dTAO Alpha price, execution slippage at a given TAO size, and pruning risk across multiple Bittensor subnets in parallel.",
    inputSchema: {
      type: "object",
      properties: {
        netuids: { type: "array", items: { type: "number" }, description: "List of netuids to compare (default [1,4,8,9,18,19,51,56,64])" },
        tao_amount: { type: "number", description: "Benchmark trade size in TAO (default 50)" }
      }
    }
  },
  {
    name: "bittensor_extrinsic_preflight",
    description: "Run an automated pre-flight safety check before staking/swapping TAO into a subnet Alpha pool (checks Finney finality lag, pruning risk, slippage policy, and round-trip spread).",
    inputSchema: {
      type: "object",
      properties: {
        netuid: { type: "number", description: "Target subnet netuid" },
        tao_amount: { type: "number", description: "Planned TAO amount (default 50)" },
        max_slippage_pct: { type: "number", description: "Maximum tolerated slippage % (default 2.0)" }
      },
      required: ["netuid"]
    }
  }
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRequest(req) {
  const { id, method, params } = req;
  try {
    if (method === "initialize") {
      return send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "taopulse-mcp", version: "1.0.0" }
        }
      });
    }
    if (method === "notifications/initialized") return;
    if (method === "tools/list") {
      return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    }
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments || {};
      let data;
      if (name === "bittensor_rpc_health_benchmark") data = await runRpcHealthBenchmark();
      else if (name === "bittensor_network_economics") data = await runNetworkEconomics();
      else if (name === "bittensor_subnet_dtao_quote") data = await runSubnetDtaoQuote(args);
      else if (name === "bittensor_compare_subnets") data = await runCompareSubnets(args);
      else if (name === "bittensor_extrinsic_preflight") data = await runPreflightCheck(args);
      else return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });

      return send({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] }
      });
    }
    if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    if (id !== undefined) {
      send({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `Error: ${err.message}` }] } });
    }
  }
}

const isMain = process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url;
if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      handleRequest(JSON.parse(trimmed));
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
  });
}
