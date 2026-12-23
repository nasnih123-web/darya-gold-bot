// SANDBOX measurement script (1.2): opens the public no-key XAU WebSockets for DUR ms and reports
// event counts, price-change cadence and receive − source-ts. Results are labelled SANDBOX (US network).
// Usage: DUR=100000 node scripts/experiments/xau-ws-bench-1.2.mjs
import WebSocket from "ws";
const DUR = Number(process.env.DUR || 90000);
const out = {};
function track(name, url, onopen, parse, ping) {
  const st = out[name] = { msgs: 0, prices: [], err: null, opened: false };
  const ws = new WebSocket(url);
  let pi;
  ws.on("open", () => { st.opened = true; onopen(ws); if (ping) pi = setInterval(() => ws.send(ping.msg), ping.every); });
  ws.on("message", (d) => { st.msgs++; const r = Date.now(); let s = d.toString(); if (s === "pong") return; try { for (const q of parse(JSON.parse(s))) st.prices.push({ ...q, r }); } catch (e) { st.err = String(e).slice(0,100); } });
  ws.on("error", (e) => st.err = String(e.message || e).slice(0, 200));
  ws.on("unexpected-response", (_q, res) => st.err = "HTTP " + res.statusCode);
  setTimeout(() => { clearInterval(pi); ws.terminate(); }, DUR);
}
track("okx_index_XAU-USD", "wss://ws.okx.com:8443/ws/v5/public", (ws) => ws.send(JSON.stringify({ op: "subscribe", args: [{ channel: "index-tickers", instId: "XAU-USD" }] })),
  (m) => (m.data || []).map((x) => ({ p: +x.idxPx, ts: +x.ts })), { msg: "ping", every: 20000 });
track("okx_swap_bbo-tbt", "wss://ws.okx.com:8443/ws/v5/public", (ws) => ws.send(JSON.stringify({ op: "subscribe", args: [{ channel: "bbo-tbt", instId: "XAU-USDT-SWAP" }] })),
  (m) => (m.data || []).map((x) => ({ p: (+x.asks[0][0] + +x.bids[0][0]) / 2, ts: +x.ts })), { msg: "ping", every: 20000 });
track("bitget_XAUUSDT_ticker", "wss://ws.bitget.com/v2/ws/public", (ws) => ws.send(JSON.stringify({ op: "subscribe", args: [{ instType: "USDT-FUTURES", channel: "ticker", instId: "XAUUSDT" }] })),
  (m) => (m.data || []).map((x) => ({ p: (+x.bidPr + +x.askPr) / 2, idx: +x.indexPrice, ts: +x.ts })), { msg: "ping", every: 25000 });
track("gate_XAU_USDT_book_ticker", "wss://fx-ws.gateio.ws/v4/ws/usdt", (ws) => ws.send(JSON.stringify({ time: Math.floor(Date.now()/1000), channel: "futures.book_ticker", event: "subscribe", payload: ["XAU_USDT"] })),
  (m) => m.event === "update" && m.result ? [{ p: (+m.result.a + +m.result.b) / 2, ts: +m.result.t }] : []);
setTimeout(() => {
  const res = {};
  for (const [k, st] of Object.entries(out)) {
    const pr = st.prices; const ch = pr.filter((x, i) => i === 0 || x.p !== pr[i - 1].p);
    const gaps = ch.slice(1).map((x, i) => x.r - ch[i].r).sort((a, b) => a - b);
    const tsGaps = []; const tss = [...new Set(ch.map(x=>x.ts))].sort((a,b)=>a-b); for (let i=1;i<tss.length;i++) tsGaps.push(tss[i]-tss[i-1]); tsGaps.sort((a,b)=>a-b);
    const lat = pr.map((x) => x.r - x.ts).sort((a, b) => a - b);
    const q = (a, f) => a.length ? a[Math.min(a.length - 1, Math.floor(f * a.length))] : null;
    res[k] = { opened: st.opened, err: st.err, msgs: st.msgs, events: pr.length, priceChanges: ch.length, changeGapMs_p50: q(gaps, .5), p90: q(gaps, .9), max: gaps.at(-1) ?? null, sourceTsGap_p50: q(tsGaps,.5), recvMinusSourceTs_p50: q(lat, .5), p90lat: q(lat,.9), first: pr[0]?.p, last: pr.at(-1)?.p, lastIdx: pr.at(-1)?.idx };
  }
  console.log(JSON.stringify({ startedUtc: new Date(Date.now() - DUR).toISOString(), durMs: DUR, env: "SANDBOX (US network, clock NTP unknown)", res }, null, 1));
  process.exit(0);
}, DUR + 1500);
