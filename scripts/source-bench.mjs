#!/usr/bin/env node
/**
 * Real-time source benchmark (spec §3.6). Connects to PUBLIC, NO-KEY endpoints only and measures
 * what they actually publish. It never signs up, never pays, never sends an API key, never trades.
 *
 *   node scripts/source-bench.mjs [seconds=100] [out.json] [label]
 *
 * The result describes the network the script ran on (e.g. "SANDBOX" or the owner's PC). It is not
 * a property of the source alone. Clock offset of the local machine is estimated from HTTP Date
 * headers (1 s resolution) and reported; publish→receive delays include that unknown offset.
 *
 * Sources:
 *  - deriv-ws        wss://ws.derivws.com/websockets/v3?app_id=1089  ticks frxXAUUSD (public demo app_id)
 *  - swissquote-http https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAU/USD
 *                    polled every 1 s ONLY to measure how often its `ts` changes (benchmark, not a feed)
 *  - gold-api-http   https://api.gold-api.com/price/XAU polled every 5 s (the current 1.0 source)
 *  - kraken-paxg-ws  wss://ws.kraken.com/v2 book PAXG/USD (tokenized-gold PROXY on a crypto exchange, NOT XAU spot;
 *                    best bid/ask approximated from incremental book updates)
 *  - wallex-usdttmn-ws wss://api.wallex.ir/connection/websocket public:USDTTMN@trade (USDT in TOMAN — an FX PROXY)
 *  - goldprice-ws-probe  wss://api.goldprice.dev/v1/stream without a key: records the server's real
 *                    answer (auth/plan error) and whether a chrome-extension Origin is refused pre-upgrade.
 */
import WebSocket from "ws";
import { writeFileSync } from "node:fs";

const SECONDS = Number(process.argv[2] ?? 100);
const OUT = process.argv[3] ?? null;
const LABEL = process.argv[4] ?? "UNLABELLED";
const t0 = Date.now();
const until = t0 + SECONDS * 1000;
const mono = () => performance.now();

function stats(arr) {
  const v = arr.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const q = (p) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))];
  const mean = v.reduce((s, x) => s + x, 0) / v.length;
  return { n: v.length, mean: Math.round(mean), median: q(0.5), p95: q(0.95), p99: q(0.99), min: v[0], max: v[v.length - 1] };
}

/** Distinct-price publication intervals + receive-publish delays + duplicate / stale share. */
function summarise(events, { staleMs = 5000 } = {}) {
  const out = { events: events.length, distinctPriceChanges: 0, duplicatePct: null, missingTimestampPct: null, stalePct: null, publishIntervalMs: null, receiveIntervalMs: null, receiveMinusPublishMs: null, futureTimestampCount: 0, outOfOrderCount: 0 };
  if (!events.length) return out;
  let dup = 0, missing = 0, stale = 0, ooo = 0, fut = 0;
  const pubIntervals = [], recvIntervals = [], delays = [];
  let lastPrice = null, lastPubChange = null, lastRecvChange = null, lastPub = null;
  for (const e of events) {
    if (e.publishedMs == null) missing++;
    else {
      if (lastPub !== null && e.publishedMs < lastPub) ooo++;
      if (e.publishedMs > e.receivedMs + 2000) fut++;
      delays.push(e.receivedMs - e.publishedMs);
      if (e.receivedMs - e.publishedMs > staleMs) stale++;
      lastPub = e.publishedMs;
    }
    if (lastPrice !== null && e.price === lastPrice) { dup++; continue; }
    if (lastPrice !== null) {
      if (e.publishedMs != null && lastPubChange != null) pubIntervals.push(e.publishedMs - lastPubChange);
      if (lastRecvChange != null) recvIntervals.push(e.receivedMono - lastRecvChange);
      out.distinctPriceChanges++;
    }
    lastPrice = e.price;
    lastPubChange = e.publishedMs ?? null;
    lastRecvChange = e.receivedMono;
  }
  out.duplicatePct = +(100 * dup / events.length).toFixed(1);
  out.missingTimestampPct = +(100 * missing / events.length).toFixed(1);
  out.stalePct = +(100 * stale / Math.max(1, events.length - missing)).toFixed(1);
  out.outOfOrderCount = ooo;
  out.futureTimestampCount = fut;
  out.publishIntervalMs = stats(pubIntervals);
  out.receiveIntervalMs = stats(recvIntervals.map(Math.round));
  out.receiveMinusPublishMs = stats(delays);
  return out;
}

const results = { label: LABEL, startedAtIso: new Date(t0).toISOString(), seconds: SECONDS, clock: {}, sources: {} };

async function clockOffset() {
  const samples = [];
  for (const u of ["https://www.google.com", "https://www.cloudflare.com"]) {
    try {
      const a = Date.now();
      const r = await fetch(u, { method: "HEAD" });
      const b = Date.now();
      const d = Date.parse(r.headers.get("date") ?? "");
      if (Number.isFinite(d)) samples.push({ url: u, localMinusServerMs: Math.round((a + b) / 2 - (d + 500)), rttMs: b - a, resolutionMs: 1000 });
    } catch (e) { samples.push({ url: u, error: String(e) }); }
  }
  return samples;
}

function wsSource(name, url, { onOpen, parse, headers } = {}) {
  return new Promise((resolve) => {
    const ev = [], log = [];
    let opened = null, closed = null, err = null, pingRtt = [];
    const ws = new WebSocket(url, { headers });
    const done = () => { try { ws.close(); } catch { /* */ } resolve({ url, openedAfterMs: opened, closeInfo: closed, error: err, framesLog: log.slice(0, 8), rawEvents: ev.length, summary: summarise(ev), pingRttMs: stats(pingRtt) }); };
    const timer = setTimeout(done, Math.max(1000, until - Date.now()));
    ws.on("open", () => { opened = Date.now() - t0; onOpen?.(ws); });
    ws.on("unexpected-response", (_req, res) => { err = `HTTP ${res.statusCode} before upgrade`; clearTimeout(timer); done(); });
    ws.on("message", (buf) => {
      const receivedMs = Date.now(), receivedMono = mono();
      // Some servers (Centrifugo) batch several JSON documents per frame, one per line.
      for (const line of buf.toString().split("\n")) {
        if (!line.trim()) continue;
        let j; try { j = JSON.parse(line); } catch { if (log.length < 8) log.push(line.slice(0, 200)); continue; }
        const p = parse ? parse(j, receivedMs, receivedMono, ws, pingRtt) : null;
        if (p) ev.push(p); else if (log.length < 8) log.push(JSON.stringify(j).slice(0, 300));
      }
    });
    ws.on("close", (code, reason) => { closed = { code, reason: reason.toString().slice(0, 200), atMs: Date.now() - t0 }; clearTimeout(timer); done(); });
    ws.on("error", (e) => { err = String(e.message ?? e); });
  });
}

async function pollSource(name, url, everyMs, extract) {
  const ev = [], errors = [];
  let lastTs = null, tsChanges = [], reqs = 0;
  while (Date.now() < until) {
    const a = mono();
    try {
      reqs++;
      const r = await fetch(url, { cache: "no-store" });
      const j = await r.json();
      const receivedMs = Date.now(), receivedMono = mono();
      const x = extract(j);
      if (x) {
        if (lastTs !== null && x.publishedMs !== lastTs) tsChanges.push(x.publishedMs - lastTs);
        if (x.publishedMs !== lastTs) ev.push({ ...x, receivedMs, receivedMono });
        lastTs = x.publishedMs;
      }
    } catch (e) { errors.push(String(e).slice(0, 120)); }
    const wait = everyMs - (mono() - a);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  return { url, pollEveryMs: everyMs, requests: reqs, errors: errors.slice(0, 5), errorCount: errors.length, newPublications: ev.length, publishTimestampChangeMs: stats(tsChanges), summary: summarise(ev), note: "HTTP polling used ONLY to measure how often the provider's own timestamp changes; poll period bounds the resolution." };
}

async function goldpriceProbe() {
  const probe = (headers) => new Promise((resolve) => {
    const frames = [];
    const ws = new WebSocket("wss://api.goldprice.dev/v1/stream", { headers });
    const t = setTimeout(() => { try { ws.close(); } catch { /* */ } resolve({ frames, result: "timeout" }); }, 15000);
    ws.on("open", () => ws.send(JSON.stringify({ action: "auth", api_key: "" })));
    ws.on("unexpected-response", (_q, res) => { clearTimeout(t); resolve({ frames, result: `HTTP ${res.statusCode} before upgrade (origin or plan refused)` }); });
    ws.on("message", (b) => frames.push(b.toString().slice(0, 400)));
    ws.on("close", (code, reason) => { clearTimeout(t); resolve({ frames, result: `closed ${code} ${reason.toString().slice(0, 120)}` }); });
    ws.on("error", (e) => frames.push(`error ${e.message}`));
  });
  return {
    noOrigin: await probe(undefined),
    chromeExtensionOrigin: await probe({ Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" }),
    note: "No API key was sent (empty string). This only shows the server's protocol answer, never price data.",
  };
}

results.clock.before = await clockOffset();
const tasks = {
  "deriv-ws": wsSource("deriv", "wss://ws.derivws.com/websockets/v3?app_id=1089", {
    onOpen: (ws) => { ws.send(JSON.stringify({ ticks: "frxXAUUSD", subscribe: 1 })); },
    parse: (j, receivedMs, receivedMono) => (j.msg_type === "tick" && j.tick ? { price: j.tick.quote, bid: j.tick.bid ?? null, ask: j.tick.ask ?? null, publishedMs: Number.isFinite(j.tick.epoch) ? j.tick.epoch * 1000 : null, receivedMs, receivedMono, timestampResolutionMs: 1000 } : null),
  }),
  "kraken-paxg-ws": (() => {
    // Best bid/ask kept locally from the book channel; each update carries the exchange timestamp.
    let bid = null, ask = null;
    return wsSource("kraken", "wss://ws.kraken.com/v2", {
      onOpen: (ws) => ws.send(JSON.stringify({ method: "subscribe", params: { channel: "book", symbol: ["PAXG/USD"], depth: 10 } })),
      parse: (j, receivedMs, receivedMono) => {
        if (j.channel !== "book" || !Array.isArray(j.data) || !j.data[0]) return null;
        const d = j.data[0];
        if (j.type === "snapshot") { bid = d.bids?.[0]?.price ?? null; ask = d.asks?.[0]?.price ?? null; }
        else { if (d.bids?.length) bid = Math.max(...d.bids.filter((x) => x.qty > 0).map((x) => x.price), bid ?? 0) || bid; if (d.asks?.length) ask = Math.min(...d.asks.filter((x) => x.qty > 0).map((x) => x.price), ask ?? Infinity); }
        const ts = Date.parse(d.timestamp ?? "");
        return bid && ask && Number.isFinite(ask) ? { price: +((bid + ask) / 2).toFixed(3), bid, ask, publishedMs: Number.isFinite(ts) ? ts : null, receivedMs, receivedMono } : null;
      },
    });
  })(),
  "wallex-usdttmn-ws": wsSource("wallex", "wss://api.wallex.ir/connection/websocket", {
    // USDT/TOMAN trades on the Wallex exchange (Centrifugo v2, public channel, no key). This is a TETHER
    // rate in TOMAN, not the cash-dollar or official/NIMA rate.
    onOpen: (ws) => { ws.send(JSON.stringify({ id: 1, connect: {} })); ws.send(JSON.stringify({ id: 2, subscribe: { channel: "public:USDTTMN@trade" } })); },
    parse: (j, receivedMs, receivedMono, ws) => {
      if (j && Object.keys(j).length === 0) { ws.send("{}"); return null; } // Centrifugo ping → pong
      const d = j?.push?.pub?.data;
      if (!d || d.price === undefined) return null;
      const ts = Date.parse(d.timestamp ?? "");
      return { price: Number(d.price), publishedMs: Number.isFinite(ts) ? ts : null, receivedMs, receivedMono, side: d.isBuyOrder ? "BUY" : "SELL" };
    },
  }),
  "swissquote-http": pollSource("swissquote", "https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAU/USD", 1000, (j) => {
    const p = Array.isArray(j) ? j[0] : null;
    const sp = p?.spreadProfilePrices?.[0];
    return p && sp ? { price: (sp.bid + sp.ask) / 2, bid: sp.bid, ask: sp.ask, publishedMs: p.ts } : null;
  }),
  "gold-api-http": pollSource("gold-api", "https://api.gold-api.com/price/XAU", 5000, (j) => (typeof j.price === "number" ? { price: j.price, publishedMs: Date.parse(j.updatedAt) } : null)),
  "goldprice-ws-probe": goldpriceProbe(),
};
for (const [k, p] of Object.entries(tasks)) results.sources[k] = await p;
results.clock.after = await clockOffset();
results.finishedAtIso = new Date().toISOString();
const json = JSON.stringify(results, null, 2);
if (OUT) writeFileSync(OUT, json);
console.log(json);
