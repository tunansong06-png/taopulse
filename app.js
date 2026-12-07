(() => {
  const ENDPOINTS = [
    { key: "finney", label: "Finney Mainnet", url: "https://entrypoint-finney.opentensor.ai:443" },
    { key: "archive", label: "Finney Archive", url: "https://archive.chain.opentensor.ai:443" },
    { key: "testnet", label: "Finney Testnet", url: "https://test.finney.opentensor.ai:443" }
  ];
  const FINNEY = ENDPOINTS[0].url;
  const RAO = 1e9;
  const SUBNET_LABELS = { 1: "Apex", 4: "Targon", 8: "Taoshi", 9: "Pretraining", 18: "Zeus", 19: "Nineteen", 51: "Celium", 56: "Gradients", 64: "Chutes" };

  let taoUsd = null;
  let nextPrune = null;
  let lastQuoteJson = null;
  let finneyLag = 0;

  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  function decodeSwapResult(arr) {
    const bytes = new Uint8Array(arr);
    const dv = new DataView(bytes.buffer);
    const u64 = (off) => Number(dv.getBigUint64(off, true)) / RAO;
    return {
      taoAmount: u64(0),
      alphaAmount: u64(8),
      taoFee: u64(16),
      alphaFee: u64(24),
      slippageTao: u64(32),
      slippageAlpha: u64(40)
    };
  }

  async function rpc(url, method, params = []) {
    const t0 = performance.now();
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    const latencyMs = Math.round(performance.now() - t0);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || "RPC error");
    return { result: j.result, latencyMs };
  }

  async function loadEconomicsAndRpcs() {
    $("#rpc-grid").innerHTML = `<div class="muted">Benchmarking Finney Mainnet, Archive &amp; Testnet...</div>`;
    try {
      const [cg, lockR, pruneR, ...rpcs] = await Promise.all([
        fetch("https://api.coingecko.com/api/v3/simple/price?ids=bittensor&vs_currencies=usd&include_24hr_change=true").then((r) => r.json()).catch(() => null),
        rpc(FINNEY, "subnetInfo_getLockCost"),
        rpc(FINNEY, "subnetInfo_getSubnetToPrune"),
        ...ENDPOINTS.map(async (ep) => {
          try {
            const [hdr, fin, health, ver] = await Promise.all([
              rpc(ep.url, "chain_getHeader"),
              rpc(ep.url, "chain_getFinalizedHead"),
              rpc(ep.url, "system_health"),
              rpc(ep.url, "state_getRuntimeVersion")
            ]);
            const best = parseInt(hdr.result?.number || "0x0", 16);
            let finBlock = best;
            try {
              const fh = await rpc(ep.url, "chain_getHeader", [fin.result]);
              finBlock = parseInt(fh.result?.number || "0x0", 16);
            } catch {}
            return { ...ep, ok: true, best, finBlock, lag: Math.max(0, best - finBlock), peers: health.result?.peers ?? 0, syncing: !!health.result?.isSyncing, spec: ver.result?.specVersion, latencyMs: hdr.latencyMs };
          } catch (e) {
            return { ...ep, ok: false, error: e.message };
          }
        })
      ]);

      taoUsd = cg?.bittensor?.usd ?? null;
      const chg = cg?.bittensor?.usd_24h_change ?? null;
      if (taoUsd) {
        $("#pill-tao").textContent = `TAO $${taoUsd.toFixed(2)} (${chg >= 0 ? "+" : ""}${Number(chg || 0).toFixed(2)}%)`;
      }
      const lockTao = Number(lockR.result || 0) / RAO;
      $("#pill-lock").textContent = `Lock Cost: ${lockTao.toFixed(1)} τ${taoUsd ? ` ($${Math.round(lockTao * taoUsd).toLocaleString()})` : ""}`;
      nextPrune = Number(pruneR.result);
      $("#pill-prune").textContent = `Next Prune: SN${nextPrune}`;
      $("#chip-prune").dataset.sn = String(nextPrune);
      $("#chip-prune").textContent = `Next-to-Prune (SN${nextPrune})`;

      const finneyNode = rpcs.find((x) => x.key === "finney");
      if (finneyNode?.ok) finneyLag = finneyNode.lag;

      $("#rpc-grid").innerHTML = rpcs
        .map((ep) =>
          ep.ok
            ? `<div class="rpc-box">
                <div class="rpc-head"><span>${esc(ep.label)}</span><span class="pill pill-emerald">${ep.latencyMs}ms</span></div>
                <div class="rpc-stat">Best Block: <strong>#${ep.best.toLocaleString()}</strong></div>
                <div class="rpc-stat">Finalized: <strong>#${ep.finBlock.toLocaleString()}</strong> (lag ${ep.lag})</div>
                <div class="rpc-stat">Peers: <strong>${ep.peers}</strong> · Spec: <strong>v${ep.spec}</strong> · Sync: <strong>${ep.syncing ? "SYNCING" : "Synced ✓"}</strong></div>
              </div>`
            : `<div class="rpc-box"><div class="rpc-head"><span>${esc(ep.label)}</span><span class="pill pill-rose">ERR</span></div><div class="rpc-stat">${esc(ep.error)}</div></div>`
        )
        .join("");
    } catch (e) {
      $("#rpc-grid").innerHTML = `<div class="muted">RPC benchmark error: ${esc(e.message)}</div>`;
    }
  }

  async function runSimulator() {
    const netuid = Math.max(1, Math.min(256, Number($("#in-netuid").value) || 64));
    const taoIn = Math.max(0.5, Number($("#in-tao").value) || 50);
    const maxSlip = Math.max(0.1, Number($("#in-maxslip").value) || 2.0);
    const sizes = [...new Set([1, 10, 50, 250, 1000, taoIn])].sort((a, b) => a - b);

    $("#curve-tbody").innerHTML = `<tr><td colspan="6" class="muted">Querying Subtensor swap_simSwapTaoForAlpha on SN${netuid}...</td></tr>`;
    try {
      const quotes = await Promise.all(
        sizes.map((s) =>
          rpc(FINNEY, "swap_simSwapTaoForAlpha", [netuid, Math.round(s * RAO)]).then((r) => ({
            taoIn: s,
            ...decodeSwapResult(r.result)
          }))
        )
      );
      const sel = quotes.find((q) => q.taoIn === taoIn) || quotes[0];
      const rtRaw = await rpc(FINNEY, "swap_simSwapAlphaForTao", [netuid, Math.max(1, Math.round(sel.alphaAmount * RAO))]);
      const rt = decodeSwapResult(rtRaw.result);
      const rtSpread = ((taoIn - rt.taoAmount) / taoIn) * 100;

      const spot = quotes[0];
      const alphaPriceTao = spot.alphaAmount > 0 ? spot.taoAmount / spot.alphaAmount : 0;
      const alphaPriceUsd = taoUsd ? alphaPriceTao * taoUsd : null;
      const selSlipPct = sel.alphaAmount + sel.slippageAlpha > 0 ? (sel.slippageAlpha / (sel.alphaAmount + sel.slippageAlpha)) * 100 : 0;

      const flags = [];
      if (nextPrune !== null && netuid === nextPrune) flags.push(`CRITICAL: SN${netuid} is currently next in line for pruning!`);
      if (selSlipPct > maxSlip) flags.push(`HIGH RISK: ${taoIn} TAO slippage (${selSlipPct.toFixed(3)}%) exceeds ${maxSlip}% limit.`);
      if (finneyLag > 10) flags.push(`WARN: Finney finality lag is ${finneyLag} blocks.`);

      const banner = $("#preflight-banner");
      banner.classList.remove("hidden", "pass", "warn", "block");
      if (flags.some((f) => f.startsWith("CRITICAL") || f.startsWith("HIGH"))) {
        banner.classList.add("block");
        banner.textContent = `PREFLIGHT BLOCKED — ${flags.join(" ")}`;
      } else if (flags.length) {
        banner.classList.add("warn");
        banner.textContent = `PREFLIGHT CAUTION — ${flags.join(" ")}`;
      } else {
        banner.classList.add("pass");
        banner.textContent = `PREFLIGHT PASS ✓ — SN${netuid} ${taoIn} TAO execution slippage ${selSlipPct.toFixed(3)}% <= ${maxSlip}% policy, round-trip spread ${rtSpread.toFixed(3)}%.`;
      }

      $("#quote-kpis").innerHTML = `
        <div class="kpi"><div class="kpi-lbl">Alpha Spot (TAO)</div><div class="kpi-val">${alphaPriceTao.toFixed(5)} τ</div></div>
        <div class="kpi"><div class="kpi-lbl">Alpha Spot (USD)</div><div class="kpi-val">${alphaPriceUsd ? `$${alphaPriceUsd.toFixed(3)}` : "N/A"}</div></div>
        <div class="kpi"><div class="kpi-lbl">${taoIn} τ → Alpha</div><div class="kpi-val">${sel.alphaAmount.toFixed(2)} α</div></div>
        <div class="kpi"><div class="kpi-lbl">Round-Trip Spread</div><div class="kpi-val">${rtSpread.toFixed(3)}%</div></div>
      `;

      $("#curve-tbody").innerHTML = quotes
        .map((q) => {
          const sp = q.alphaAmount + q.slippageAlpha > 0 ? (q.slippageAlpha / (q.alphaAmount + q.slippageAlpha)) * 100 : 0;
          const cls = sp <= 1 ? "tag-ok" : sp <= 3 ? "tag-warn" : "tag-bad";
          return `<tr>
            <td><strong>${q.taoIn} τ</strong></td>
            <td>${taoUsd ? `$${Math.round(q.taoIn * taoUsd).toLocaleString()}` : "--"}</td>
            <td>${q.alphaAmount.toFixed(3)} α</td>
            <td>${q.taoFee.toFixed(5)} τ</td>
            <td>${q.slippageAlpha.toFixed(3)} α</td>
            <td class="${cls}">${sp.toFixed(3)}%</td>
          </tr>`;
        })
        .join("");

      lastQuoteJson = { netuid, taoIn, alphaPriceTao, alphaPriceUsd, alphaOut: sel.alphaAmount, roundTripTaoBack: rt.taoAmount, roundTripSpreadPct: Number(rtSpread.toFixed(3)), flags };
    } catch (e) {
      $("#curve-tbody").innerHTML = `<tr><td colspan="6" class="tag-bad">Error: ${esc(e.message)}</td></tr>`;
    }
  }

  async function runScreener() {
    const ids = [...new Set([1, 4, 8, 9, 18, 19, 51, 56, 64, nextPrune || 49])];
    $("#screener-tbody").innerHTML = `<tr><td colspan="6" class="muted">Fetching live Finney quotes for ${ids.length} subnets...</td></tr>`;
    const rows = await Promise.all(
      ids.map(async (id) => {
        try {
          const [q1, q50] = await Promise.all([
            rpc(FINNEY, "swap_simSwapTaoForAlpha", [id, RAO]),
            rpc(FINNEY, "swap_simSwapTaoForAlpha", [id, 50 * RAO])
          ]);
          const d1 = decodeSwapResult(q1.result);
          const d50 = decodeSwapResult(q50.result);
          const pTao = d1.alphaAmount > 0 ? d1.taoAmount / d1.alphaAmount : 0;
          const slip = d50.alphaAmount + d50.slippageAlpha > 0 ? (d50.slippageAlpha / (d50.alphaAmount + d50.slippageAlpha)) * 100 : 100;
          return { id, ok: true, pTao, alpha50: d50.alphaAmount, slip, prune: id === nextPrune };
        } catch (e) {
          return { id, ok: false, error: e.message };
        }
      })
    );
    rows.sort((a, b) => (a.slip ?? 999) - (b.slip ?? 999));
    $("#screener-tbody").innerHTML = rows
      .map((r) => {
        if (!r.ok) return `<tr><td>SN${r.id}</td><td colspan="5" class="muted">${esc(r.error)}</td></tr>`;
        const cls = r.prune ? "tag-bad" : r.slip <= 1 ? "tag-ok" : r.slip <= 3 ? "tag-warn" : "tag-bad";
        return `<tr>
          <td><button class="chip" data-pick="${r.id}">SN${r.id}${SUBNET_LABELS[r.id] ? ` ${SUBNET_LABELS[r.id]}` : ""}</button></td>
          <td>${r.pTao.toFixed(5)} τ</td>
          <td>${taoUsd ? `$${(r.pTao * taoUsd).toFixed(2)}` : "--"}</td>
          <td>${r.alpha50.toFixed(1)} α</td>
          <td class="${cls}">${r.slip.toFixed(3)}%</td>
          <td class="${cls}">${r.prune ? "PRUNE RISK !" : r.slip <= 1 ? "DEEP ✓" : "THIN"}</td>
        </tr>`;
      })
      .join("");

    document.querySelectorAll("[data-pick]").forEach((b) => {
      b.addEventListener("click", () => {
        $("#in-netuid").value = b.dataset.pick;
        runSimulator();
      });
    });
  }

  $("#btn-refresh-rpc").addEventListener("click", loadEconomicsAndRpcs);
  $("#btn-sim").addEventListener("click", runSimulator);
  $("#btn-screen").addEventListener("click", runScreener);
  document.querySelectorAll(".chip[data-sn]").forEach((c) => {
    c.addEventListener("click", () => {
      $("#in-netuid").value = c.dataset.sn;
      runSimulator();
    });
  });

  function copyBtn(btn, txt) {
    navigator.clipboard.writeText(txt).then(() => {
      const old = btn.textContent;
      btn.textContent = "Copied ✓";
      setTimeout(() => (btn.textContent = old), 1400);
    });
  }
  $("#btn-copy-quote").addEventListener("click", () => copyBtn($("#btn-copy-quote"), JSON.stringify(lastQuoteJson || {}, null, 2)));
  $("#btn-copy-mcp").addEventListener("click", () => copyBtn($("#btn-copy-mcp"), $("#mcp-code").textContent));

  (async () => {
    await loadEconomicsAndRpcs();
    await Promise.all([runSimulator(), runScreener()]);
  })();
})();
