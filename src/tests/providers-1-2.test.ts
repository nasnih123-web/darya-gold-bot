// 1.2 providers against LOCAL FIXTURE servers / FIXTURE payloads. Every price, timestamp and frame here
// is FIXTURE data shaped after the documented protocols; nothing here measures a real provider.
import { describe, expect, it } from "vitest";
import { WebSocketServer, WebSocket, type WebSocket as ServerSocket } from "ws";
import type { AddressInfo } from "node:net";
import { OkxIndexProvider, parseOkxIndexRow } from "../core/market-data/providers/okx-index-provider";
import { parseTalasanjPrices, SseParser, TalasanjStream, type StreamFetch } from "../core/market-data/providers/talasanj";
import { ProviderManager } from "../core/market-data/providers/provider-manager";
import type { PriceEvent, WsLike } from "../core/market-data/providers/provider-interface";
import { validateFx, DEFAULT_FX_VALIDATION } from "../core/market-data/fx/fx-rate";

const wsFactory = (url: string) => new WebSocket(url) as unknown as WsLike;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timeout waiting for condition");
    await sleep(10);
  }
}

async function okxFixture(onSub: (s: ServerSocket) => void, opts: { error?: boolean } = {}) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const received: string[] = [];
  const conns: ServerSocket[] = [];
  wss.on("connection", (s) => {
    conns.push(s);
    s.on("message", (m) => {
      const t = m.toString();
      received.push(t);
      if (t === "ping") return s.send("pong");
      if (opts.error) return s.send(JSON.stringify({ event: "error", code: "60018", msg: "FIXTURE doesn't exist" }));
      s.send(JSON.stringify({ event: "subscribe", arg: { channel: "index-tickers", instId: "XAU-USD" }, connId: "fx1" }));
      onSub(s);
    });
  });
  return {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    received,
    conns,
    close: () => new Promise<void>((r) => {
      for (const c of conns) c.terminate();
      wss.close(() => r());
    }),
  };
}

const row = (px: string, ts: number) => ({ instId: "XAU-USD", idxPx: px, high24h: "1", low24h: "1", open24h: "1", sodUtc0: "1", sodUtc8: "1", ts: String(ts) });

describe("OKX XAU-USD index provider (FIXTURE server)", () => {
  it("parses a documented row; rejects other instruments, bad numbers and absurd prices", () => {
    const q = parseOkxIndexRow(row("3621.48", 1798059500261));
    expect(q).toMatchObject({ symbol: "XAUUSD", price: 3621.48, bid: null, ask: null, sourceTimestampUtcMs: 1798059500261, publishedAtUtcMs: 1798059500261 });
    expect(parseOkxIndexRow({ ...row("3621.48", 1), instId: "XAU-USDT" })).toBeNull();
    expect(parseOkxIndexRow(row("abc", 1798059500261))).toBeNull();
    expect(parseOkxIndexRow(row("36.2", 1798059500261))).toBeNull();
    // A missing/odd ts stays null (flagged), never replaced by the receive time.
    expect(parseOkxIndexRow({ ...row("3621.48", 1), ts: "x" })?.publishedAtUtcMs).toBeNull();
  });

  it("is NOT_CONFIGURED (no socket) until the owner enables it", () => {
    const p = new OkxIndexProvider(() => false, { ws: wsFactory });
    p.start();
    expect(p.status().state).toBe("NOT_CONFIGURED");
    expect(p.socketsCreated).toBe(0);
  });

  it("subscribes, goes LIVE on the ack, emits events with the provider ts, answers pings as text", async () => {
    const t0 = Date.now();
    const f = await okxFixture((s) => {
      s.send(JSON.stringify({ arg: { channel: "index-tickers", instId: "XAU-USD" }, data: [row("3621.10", t0 - 40)] }));
      setTimeout(() => s.send(JSON.stringify({ arg: { channel: "index-tickers", instId: "XAU-USD" }, data: [row("3621.35", t0 + 200)] })), 30);
    });
    const p = new OkxIndexProvider(() => true, { ws: wsFactory, url: f.url, pingEveryMs: 50 });
    const ev: PriceEvent[] = [];
    p.onEvent((e) => ev.push(e));
    p.start();
    await until(() => ev.length >= 2);
    await until(() => f.received.includes("ping"));
    expect(JSON.parse(f.received[0] as string)).toEqual({ op: "subscribe", args: [{ channel: "index-tickers", instId: "XAU-USD" }] });
    expect(p.status().state).toBe("LIVE");
    expect(ev.map((e) => e.price)).toEqual([3621.1, 3621.35]);
    expect(ev[1]?.publishedAtUtcMs).toBe(t0 + 200);
    expect(ev[1]?.receivedAtUtcMs).not.toBe(t0 + 200);
    expect(p.socketsCreated).toBe(1);
    p.start(); // single connection
    expect(p.socketsCreated).toBe(1);
    p.stop();
    await f.close();
  });

  it("an OKX error event is terminal (never retried automatically)", async () => {
    const f = await okxFixture(() => undefined, { error: true });
    const p = new OkxIndexProvider(() => true, { ws: wsFactory, url: f.url, backoffBaseMs: 10 });
    p.start();
    await until(() => p.status().state === "STOPPED_TERMINAL");
    expect(p.status().lastError).toMatch(/okx error 60018/);
    await sleep(60);
    expect(p.socketsCreated).toBe(1);
    await f.close();
  });

  it("the manager prefers a LIVE OKX index and gives it the live label only with measured quality and fresh ts", async () => {
    let t = Date.now();
    const f = await okxFixture((s) => {
      let px = 3600;
      const iv = setInterval(() => {
        px += 0.05;
        t = Date.now();
        if (s.readyState === 1) s.send(JSON.stringify({ arg: { channel: "index-tickers", instId: "XAU-USD" }, data: [row(px.toFixed(2), t)] }));
        else clearInterval(iv);
      }, 5);
    });
    const p = new OkxIndexProvider(() => true, { ws: wsFactory, url: f.url });
    const m = new ProviderManager([p], Date.now);
    m.ensureStarted();
    await until(() => (p.status().lastEvent?.sequence ?? 0) > 3);
    // Not enough measured changes yet ⇒ UNVERIFIED ⇒ no live label.
    const early = m.status();
    if (early.providers[0]?.quality === "UNVERIFIED") expect(early.liveLabel).toBe(false);
    await until(() => m.status().liveLabel, 8000);
    expect(m.status().selected).toBe("okx/index-tickers/XAU-USD");
    p.stop();
    await f.close();
  }, 15000);
});

const TAL = (over: Record<string, unknown> = {}) => ({
  updated_at: "2026-12-23T18:28:28.000Z",
  market_open: true,
  unit: "toman",
  prices: {
    mazaneh: { name_fa: "مظنه آبشده، هر مثقال", price: 107735000, change_pct: 0.01 },
    usd: { name_fa: "دلار تهران", price: 287700, change_pct: 0, updated_at: "2026-12-23T17:35:04.000Z" },
    ounce: { name_fa: "اونس جهانی طلا", price: 3621.69, unit: "usd", change_pct: 0.36, market_open: true },
  },
  attribution: { text: "قیمت‌ها از طلاسنج", url: "https://talasanj.info", required: true, status: "pending" },
  ...over,
});

describe("Talasanj reference feed (FIXTURE payloads)", () => {
  it("parses the documented /prices shape: ounce has NO publication time; usd is typed UNKNOWN with its own updated_at", () => {
    const s = parseTalasanjPrices(TAL(), 1_000);
    expect(s?.ounceUsd).toBe(3621.69);
    expect(s?.ouncePublishedAtUtcMs).toBeNull();
    expect(s?.mazanehToman).toBe(107735000);
    expect(s?.domesticUpdatedAtUtcMs).toBe(Date.parse("2026-12-23T18:28:28.000Z"));
    expect(s?.usd).toMatchObject({ rateType: "UNKNOWN", unit: "TOMAN", value: 287700, publishedAtUtcMs: Date.parse("2026-12-23T17:35:04.000Z"), receivedAtUtcMs: 1_000 });
    expect(s?.attributionStatus).toBe("pending");
  });
  it("rejects rial payloads (unit must be toman) and garbage", () => {
    expect(parseTalasanjPrices(TAL({ unit: "rial" }), 1)).toBeNull();
    expect(parseTalasanjPrices("x", 1)).toBeNull();
  });
  it("an UNKNOWN-typed rate can never pass validation for a model that declared a type", () => {
    const s = parseTalasanjPrices(TAL(), Date.parse("2026-12-23T17:35:10.000Z"));
    const v = validateFx(s?.usd as NonNullable<typeof s>["usd"] & object, Date.parse("2026-12-23T17:35:10.000Z"), { ...DEFAULT_FX_VALIDATION, modelRateType: "FREE_MARKET_CASH", modelSide: null });
    expect(v.validation).not.toBe("VALID");
  });
  it("SSE parser: events across chunk boundaries, comments (pings) ignored", () => {
    const p = new SseParser();
    expect(p.push(": ping\n\nevent: pri")).toEqual([]);
    const out = p.push('ces\ndata: {"a":1}\n\nevent: prices\ndata: {"a":2}\n\n');
    expect(out).toEqual([{ event: "prices", data: '{"a":1}' }, { event: "prices", data: '{"a":2}' }]);
  });
  it("stream client: key only in the Authorization header, emits snapshots, single connection, 401 is terminal", async () => {
    const calls: { url: string; headers: Readonly<Record<string, string>> }[] = [];
    let release: (v: { status: number }) => void = () => undefined;
    const open: StreamFetch = (url, headers, onChunk) => {
      calls.push({ url, headers });
      onChunk(`event: prices\ndata: ${JSON.stringify(TAL())}\n\n`);
      onChunk(`event: prices\ndata: ${JSON.stringify(TAL({ prices: { ...TAL().prices, ounce: { price: 3622.0 } } }))}\n\n`);
      return new Promise((r) => (release = r));
    };
    const st = new TalasanjStream(() => "FIXTURE_KEY", { open, url: "http://127.0.0.1:1/stream" });
    const got: number[] = [];
    st.onSnapshot((s) => got.push(s.ounceUsd ?? 0));
    st.start();
    st.start();
    await until(() => got.length === 2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).not.toMatch(/key/i);
    expect(calls[0]?.headers["Authorization"]).toBe("Bearer FIXTURE_KEY");
    expect(st.status().state).toBe("LIVE");
    expect(st.ounceChangeTimes).toHaveLength(2);
    release({ status: 401 });
    await until(() => st.status().state === "STOPPED_TERMINAL");
    st.stop();
  });
  it("without a key it stays NOT_CONFIGURED and opens nothing", () => {
    let n = 0;
    const st = new TalasanjStream(() => null, { open: async () => (n++, { status: 200 }) });
    st.start();
    expect(st.status().state).toBe("NOT_CONFIGURED");
    expect(n).toBe(0);
  });
});
