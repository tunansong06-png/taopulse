# TaoPulse — Bittensor Subtensor Live Diagnostics, dTAO AMM Simulator & Stdio MCP Server

> Built for the **2026 Bittensor Global Hackathon (Track 2: Developer Tools & Infrastructure)**.
> **Live Web Console (Zero Backend, Zero API Key):** https://taopulse.pages.dev

## What TaoPulse Solves
Bittensor dTAO developers, subnet operators, and staking bots constantly run blind against public RPC lag, exact on-chain AMM slippage, round-trip spreads, and subnet pruning risk (`getSubnetToPrune`). Most tools either require heavy Python SDK environments (`bittensor`) or paid third-party indexer keys.

**TaoPulse** queries Bittensor Finney Mainnet, Archive, and Testnet Substrate JSON-RPC **directly** from either the browser or a zero-dependency Node.js 20+ stdio MCP server, decoding Subtensor's 48-byte SCALE `SwapResult` payloads natively in JavaScript.

## Key Features
1. **Multi-Endpoint Subtensor RPC Telemetry:** Benchmarks Finney Mainnet (`entrypoint-finney.opentensor.ai`), Finney Archive (`archive.chain.opentensor.ai`), and Testnet (`test.finney.opentensor.ai`) in parallel for block height, finality lag, peer count, runtime spec version, and latency.
2. **On-Chain dTAO Swap & Round-Trip Spread Simulator:** Calls live `swap_simSwapTaoForAlpha` and `swap_simSwapAlphaForTao` across `1 / 10 / 50 / 250 / 1000 TAO` to reveal true protocol fees, implied Alpha price, slippage curves, and immediate round-trip spread.
3. **Subnet Registration Lock Cost & Pruning Monitor:** Tracks live `subnetInfo_getLockCost` (RAO/TAO/USD) and highlights `subnetInfo_getSubnetToPrune` inside every pre-flight check.
4. **Zero-Dependency Stdio MCP Server (`taopulse-mcp.mjs`):** Exposes 5 on-chain Bittensor tools (`bittensor_rpc_health_benchmark`, `bittensor_network_economics`, `bittensor_subnet_dtao_quote`, `bittensor_compare_subnets`, `bittensor_extrinsic_preflight`) to Claude Code, Cursor, and Claude Desktop.

## Quick Start (MCP Server & Live Tests)
```bash
node run-tests.mjs
```
Spawns `taopulse-mcp.mjs` over JSON-RPC 2.0 stdio and runs 6 live verification assertions directly against Bittensor Finney Mainnet.

## License
MIT
