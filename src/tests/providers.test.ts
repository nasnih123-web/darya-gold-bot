// Real-time provider engine against LOCAL FIXTURE WebSocket servers (spec §3.5, §14 "تست منابع داده").
// Every server, price and timestamp here is FIXTURE data; nothing here measures a real provider.
import { WebSocketServer, WebSocket, type WebSocket as ServerSocket } from "ws";
import type { AddressInfo } from "node:net";
import { GoldpriceProvider } from "../core/market-data/providers/goldprice-provider";
import { TiingoFxProvider } from "../core/market-data/providers/secondary-provider";
import { ProviderManager } from "../core/market-data/providers/provider-manager";
import { EventValidator, SourceHealth, DEFAULT_QUALITY, dist } from "../core/market-data/providers/source-health";
import { compareEvents } from "../core/market-data/providers/source-comparison";
import type { PriceEvent, RawQuote, WsLike } from "../core/market-data/providers/provider-interface";

const wsFactory = (url: string) => new WebSocket(url) as unknown as WsLike;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error("timeout waiting for condition");
    await sleep(10);
  }
}

interface Fixture {
  url: string;
  wss: WebSocketServer;
  conns: ServerSocket[];
  received: string[];
  close(): Promise<void>;
}
async function fixtureServer(onConn: (s: ServerSocket, f: Fixture) => void): Promise<Fixture> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const f: Fixture = {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    wss,
    conns: [],
    received: [],
    close: () => new Promise<void>((r) => {
      for (const c of f.conns) c.terminate();
      wss.close(() => r());
    }),
  };
  wss.on("connection", (s) => {
    f.conns.push(s);
    s.on("message", (m) => f.received.push(m.toString()));
    onConn(s, f);
  });
  return f;
}

/** FIXTURE goldprice-like server: welcome after auth, subscribed after subscribe, then `ticks`. */
function goldpriceLike(ticks: (s: ServerSocket) => void, opts: { rejectKey?: boolean } = {}) {
  return (s: ServerSocket) => {
    s.on("message", (m) => {
      const j = JSON.parse(m.toString()) as { action: string; api_key?: string };
      if (j.action === "auth") {
        if (opts.rejectKey) {
          s.send(JSON.stringify({ type: "error", code: "unauthenticated", message: "FIXTURE" }));
          s.close(4401);
          return;
        }
        s.send(JSON.stringify({ type: "welcome", tier: "FIXTURE", limits: { max_symbols: 3 } }));
      } else if (j.action === "subscribe") {
        s.send(JSON.stringify({ type: "subscribed", symbols: ["XAU-USD-SPOT"] }));
        ticks(s);
      } else if (j.action === "ping") s.send(JSON.stringify({ type: "pong" }));
    });
  };
}
const tick = (price: string, computedAt: number | null, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "tick", symbol: "XAU-USD-SPOT", price, ...(computedAt === null ? {} : { computed_at: new Date(computedAt).toISOString() }), ...extra });

let servers: Fixture[] = [];
let providers: { stop(): void }[] = [];
afterEach(async () => {
  for (const p of providers) p.stop();
  for (const s of servers) await s.close();
  servers = [];
  providers = [];
});

describe("goldprice provider vs FIXTURE server", () => {
  it("auth in the first frame (key never in the URL), subscribe after welcome, ticks keep publish ≠ receive time, source timestamp flagged missing", async () => {
    const pub = Date.now() - 800;
    const srv = await fixtureServer(goldpriceLike((s) => s.send(tick("3607.58", pub))));
    servers.push(srv);
    const p = new GoldpriceProvider(() => "FIXTURE-KEY", { ws: wsFactory, url: srv.url });
    providers.push(p);
    const events: PriceEvent[] = [];
    p.onEvent((e) => events.push(e));
    p.start();
    await until(() => events.length === 1);
    expect(srv.url).not.toMatch(/FIXTURE-KEY/);
    expect(JSON.parse(srv.received[0]!)).toEqual({ action: "auth", api_key: "FIXTURE-KEY" });
    expect(JSON.parse(srv.received[1]!)).toEqual({ action: "subscribe", symbols: ["XAU-USD-SPOT"] });
    const e = events[0]!;
    expect(e.price).toBe(3607.58);
    expect(e.publishedAtUtcMs).toBe(pub);
    expect(e.receivedAtUtcMs).toBeGreaterThan(pub);
    expect(e.sourceTimestampUtcMs).toBeNull();
    expect(e.flags).toContain("SOURCE_TIMESTAMP_MISSING");
    expect(e.bid).toBeNull();
    expect(p.status().state).toBe("LIVE");
    expect(p.status().quality).toBe("UNVERIFIED"); // one tick is no evidence
  });

  it("a tick without computed_at is flagged — the receive time is never substituted", async () => {
    const srv = await fixtureServer(goldpriceLike((s) => s.send(tick("3600.10", null))));
    servers.push(srv);
    const p = new GoldpriceProvider(() => "K", { ws: wsFactory, url: srv.url });
    providers.push(p);
    const ev: PriceEvent[] = [];
    p.onEvent((e) => ev.push(e));
    p.start();
    await until(() => ev.length === 1);
    expect(ev[0]!.publishedAtUtcMs).toBeNull();
    expect(ev[0]!.flags).toContain("PUBLISH_TIMESTAMP_MISSING");
  });

  it("duplicates, out-of-order and future timestamps are not emitted as new prices", async () => {
    const t = Date.now() - 3000;
    const srv = await fixtureServer(goldpriceLike((s) => {
      s.send(tick("3600.00", t));
      s.send(tick("3600.00", t)); // duplicate
      s.send(tick("3600.50", t - 1000)); // out of order
      s.send(tick("3601.00", Date.now() + 60_000)); // future
      s.send(tick("3601.20", t + 1000)); // valid
    }));
    servers.push(srv);
    const p = new GoldpriceProvider(() => "K", { ws: wsFactory, url: srv.url });
    providers.push(p);
    const ev: PriceEvent[] = [];
    p.onEvent((e) => ev.push(e));
    p.start();
    await until(() => ev.length >= 2);
    await sleep(50);
    expect(ev.map((e) => e.price)).toEqual([3600, 3601.2]);
    expect(ev.map((e) => e.sequence)).toEqual([1, 2]);
    const h = p.health.summary(performance.now());
    expect(h.duplicatePct).toBeGreaterThan(0);
  });

  it("provider is_stale flag ⇒ event marked stale", async () => {
    const srv = await fixtureServer(goldpriceLike((s) => s.send(tick("3600.00", Date.now() - 100, { is_stale: true }))));
    servers.push(srv);
    const p = new GoldpriceProvider(() => "K", { ws: wsFactory, url: srv.url });
    providers.push(p);
    const ev: PriceEvent[] = [];
    p.onEvent((e) => ev.push(e));
    p.start();
    await until(() => ev.length === 1);
    expect(ev[0]!.isStale).toBe(true);
    expect(ev[0]!.flags).toEqual(expect.arrayContaining(["PROVIDER_STALE_FLAG", "STALE"]));
  });

  it("server drop ⇒ reconnect with backoff, ONE snapshot per (re)connection, still one connection at a time", async () => {
    let n = 0;
    const srv = await fixtureServer(goldpriceLike((s) => {
      n++;
      s.send(tick(n === 1 ? "3600.00" : "3602.00", Date.now() - 200 + n));
      if (n === 1) setTimeout(() => s.terminate(), 30);
    }));
    servers.push(srv);
    const snaps: string[] = [];
    const p = new GoldpriceProvider(() => "K", {
      ws: wsFactory,
      url: srv.url,
      backoffBaseMs: 20,
      random: () => 1,
      snapshotFetch: async (url, headers) => {
        snaps.push(`${url} ${headers["X-API-Key"]}`);
        return { status: 200, json: { symbols: [{ price: "3601.00", computed_at: new Date(Date.now() - 500).toISOString(), is_stale: false, sources: [{ source_timestamp: new Date(Date.now() - 600).toISOString() }] }] } };
      },
    });
    providers.push(p);
    const ev: PriceEvent[] = [];
    p.onEvent((e) => ev.push(e));
    p.start();
    p.start(); // second start: no second socket
    await until(() => ev.some((e) => e.price === 3602));
    expect(p.socketsCreated).toBe(2);
    expect(p.status().reconnects).toBe(1);
    expect(snaps.length).toBe(2);
    const [snapUrl, snapKey] = snaps[0]!.split(" ");
    expect(snapKey).toBe("K"); // key travels in the X-API-Key header…
    expect(snapUrl).not.toMatch(/api_key|K$/); // …never in the URL
    const snap = ev.find((e) => e.flags.includes("SNAPSHOT"));
    expect(snap?.sourceTimestampUtcMs).not.toBeNull();
    expect(srv.conns.filter((c) => c.readyState === 1).length).toBe(1);
  });

  it("invalid key ⇒ terminal (close 4401), never retried", async () => {
    const srv = await fixtureServer(goldpriceLike(() => undefined, { rejectKey: true }));
    servers.push(srv);
    const p = new GoldpriceProvider(() => "BAD", { ws: wsFactory, url: srv.url, backoffBaseMs: 10 });
    providers.push(p);
    p.start();
    await until(() => p.status().state === "STOPPED_TERMINAL");
    await sleep(80);
    expect(p.socketsCreated).toBe(1);
    expect(p.status().lastError).toMatch(/unauthenticated|4401/);
  });

  it("no key ⇒ NOT_CONFIGURED, no connection attempt", () => {
    const p = new GoldpriceProvider(() => null, { ws: () => { throw new Error("must not connect"); } });
    p.start();
    expect(p.status().state).toBe("NOT_CONFIGURED");
    expect(p.socketsCreated).toBe(0);
  });

  it("silent connection (no tick, no heartbeat) ⇒ heartbeat timeout ⇒ reconnect", async () => {
    const srv = await fixtureServer(goldpriceLike(() => undefined));
    servers.push(srv);
    const p = new GoldpriceProvider(() => "K", { ws: wsFactory, url: srv.url, heartbeatTimeoutMs: 80, backoffBaseMs: 10, random: () => 1 });
    providers.push(p);
    p.start();
    await until(() => p.socketsCreated >= 2, 2000);
    expect(p.status().lastError).toMatch(/heartbeat timeout/);
  });

  it("market closed state ⇒ MARKET_CLOSED (no live label)", async () => {
    const srv = await fixtureServer(goldpriceLike((s) => s.send(JSON.stringify({ type: "state", symbol: "XAU-USD-SPOT", state: "closed", reason: "market_closed", next_open: "FIXTURE" }))));
    servers.push(srv);
    const p = new GoldpriceProvider(() => "K", { ws: wsFactory, url: srv.url });
    providers.push(p);
    const m = new ProviderManager([p], () => Date.now());
    m.ensureStarted();
    await until(() => p.status().state === "MARKET_CLOSED");
    expect(m.status().liveLabel).toBe(false);
    expect(m.status().blocks).toContain("MARKET_CLOSED");
  });
});

describe("Tiingo-like secondary provider vs FIXTURE server", () => {
  it("token in the first frame, bid/ask/mid parsed, quote time kept, never the receive time", async () => {
    const qt = new Date(Date.now() - 300).toISOString();
    const srv = await fixtureServer((s) => s.on("message", () => {
      s.send(JSON.stringify({ messageType: "I", response: { code: 200, message: "FIXTURE" } }));
      s.send(JSON.stringify({ service: "fx", messageType: "A", data: ["Q", "xauusd", qt, 1e6, 3605.0, 3605.25, 1e6, 3605.5] }));
    }));
    servers.push(srv);
    const p = new TiingoFxProvider(() => "FIXTURE-TOKEN", { ws: wsFactory, url: srv.url });
    providers.push(p);
    const ev: PriceEvent[] = [];
    p.onEvent((e) => ev.push(e));
    p.start();
    await until(() => ev.length === 1);
    expect(JSON.parse(srv.received[0]!)).toMatchObject({ eventName: "subscribe", authorization: "FIXTURE-TOKEN", eventData: { tickers: ["xauusd"] } });
    expect(ev[0]).toMatchObject({ price: 3605.25, bid: 3605, ask: 3605.5, sourceTimestampUtcMs: Date.parse(qt), publishedAtUtcMs: Date.parse(qt) });
  });
});

describe("EventValidator / SourceHealth (pure, FIXTURE values)", () => {
  const Q = (price: number, pub: number | null, o: Partial<RawQuote> = {}): RawQuote => ({ symbol: "X", price, bid: null, ask: null, sourceTimestampUtcMs: null, publishedAtUtcMs: pub, providerStale: false, snapshot: false, ...o });
  it("wall-clock jump between two messages is flagged CLOCK_JUMP (monotonic vs wall)", () => {
    const v = new EventValidator();
    v.check(Q(1, 1000), 2000, 100);
    expect(v.check(Q(2, 2000), 3000 + 10_000, 1100).flags).toContain("CLOCK_JUMP");
  });
  it("receive − publish above the limit ⇒ STALE", () => {
    expect(new EventValidator().check(Q(1, 1000), 1000 + 6000, 0).flags).toContain("STALE");
  });
  it("quality stays UNVERIFIED until enough distinct changes; then OK only if every measured threshold holds", () => {
    const h = new SourceHealth({ ...DEFAULT_QUALITY, minDistinctChanges: 10 });
    const v = new EventValidator();
    h.connected(0);
    for (let i = 0; i < 5; i++) { const q = Q(100 + i, i * 1000); h.record(q, v.check(q, i * 1000 + 200, i * 1000), i * 1000 + 200, i * 1000); }
    expect(h.quality(5000).quality).toBe("UNVERIFIED");
    for (let i = 5; i < 20; i++) { const q = Q(100 + i, i * 1000); h.record(q, v.check(q, i * 1000 + 200, i * 1000), i * 1000 + 200, i * 1000); }
    expect(h.quality(20_000)).toEqual({ quality: "OK", reasonsFa: [] });
    const slow = new SourceHealth({ ...DEFAULT_QUALITY, minDistinctChanges: 10 });
    const v2 = new EventValidator();
    slow.connected(0);
    for (let i = 0; i < 20; i++) { const q = Q(100 + i, i * 30_000); slow.record(q, v2.check(q, i * 30_000 + 200, i * 30_000), i * 30_000 + 200, i * 30_000); }
    const verdict = slow.quality(600_000);
    expect(verdict.quality).toBe("DEGRADED"); // a 30 s source is not "fast", whatever its transport
    expect(verdict.reasonsFa.join()).toMatch(/فاصلهٔ انتشار/);
  });
  it("a WebSocket that repeats the same price every 100 ms is NOT fast: distinct-change intervals are what count", () => {
    const h = new SourceHealth({ ...DEFAULT_QUALITY, minDistinctChanges: 3 });
    const v = new EventValidator();
    h.connected(0);
    let t = 0;
    for (let k = 0; k < 5; k++) for (let i = 0; i < 300; i++) { t += 100; const q = Q(100 + k, t); h.record(q, v.check(q, t + 50, t), t + 50, t); }
    const s = h.summary(t);
    expect(s.events).toBe(1500);
    expect(s.distinctChanges).toBe(4);
    expect(s.publishIntervalMs!.median).toBe(30_000);
  });
  it("dist() percentiles", () => {
    expect(dist([1, 2, 3, 4, 100])).toMatchObject({ n: 5, median: 3, p95: 100, max: 100 });
  });
  it("cross-source comparison only when publish times are close", () => {
    const e = (price: number, pub: number | null): PriceEvent => ({ sourceId: "a", symbol: "X", price, bid: null, ask: null, sourceTimestampUtcMs: null, publishedAtUtcMs: pub, receivedAtUtcMs: 0, receivedMonotonicMs: 0, sequence: 1, isStale: false, connectionState: "LIVE", sourceQuality: "OK", flags: [] });
    expect(compareEvents(e(3600, 1000), e(3600.36, 1500))).toMatchObject({ comparable: true, divergent: false });
    expect(compareEvents(e(3600, 1000), e(3610, 1500)).divergent).toBe(true);
    expect(compareEvents(e(3600, 1000), e(3600, 9000)).reason).toBe("TIME_SKEW");
    expect(compareEvents(e(3600, null), e(3600, 9000)).reason).toBe("MISSING_TIMESTAMP");
  });
});

describe("ProviderManager", () => {
  it("no provider configured ⇒ no live label, no signals", () => {
    const m = new ProviderManager([new GoldpriceProvider(() => null, { ws: wsFactory })], () => Date.now());
    m.ensureStarted();
    expect(m.status()).toMatchObject({ liveLabel: false, signalsAllowed: false, blocks: ["NO_PROVIDER_CONFIGURED"] });
  });
  it("LIVE but UNVERIFIED quality ⇒ not operational; after the outage ⇒ NOT_CONNECTED, last price kept only with its age", async () => {
    const srv = await fixtureServer(goldpriceLike((s) => s.send(tick("3600.00", Date.now() - 100))));
    servers.push(srv);
    const p = new GoldpriceProvider(() => "K", { ws: wsFactory, url: srv.url, backoffBaseMs: 5000 });
    providers.push(p);
    const m = new ProviderManager([p], () => Date.now());
    m.ensureStarted();
    m.ensureStarted();
    await until(() => p.status().lastEvent !== null);
    expect(p.socketsCreated).toBe(1);
    expect(m.status().blocks).toContain("QUALITY_UNVERIFIED");
    expect(m.status().liveLabel).toBe(false);
    for (const c of srv.conns) c.terminate();
    await until(() => p.status().state !== "LIVE");
    const st = m.status();
    expect(st.liveLabel).toBe(false);
    expect(st.signalsAllowed).toBe(false);
    expect(st.blocks).toContain("NOT_CONNECTED");
    expect(st.latest?.price).toBe(3600);
    expect(st.ageMs).not.toBeNull();
  });
});
