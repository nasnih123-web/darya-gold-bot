// Service-worker feed hub, GET_FEEDS / GET_OUNCE / GET_ANALYSIS wiring and the panel's honest source/FX
// text. FIXTURE servers and values only; no real provider, no real key.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { WebSocketServer, WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { FeedHub, FEED_KEYS } from "../extension/background/feeds";
import { createHandler } from "../extension/background/handler";
import { HistoryDb } from "../storage/history-db";
import { MemoryBackend, TypedStore } from "../storage/kv";
import { feedLines } from "../extension/panel/feeds-view";
import { liveAnalysis } from "../core/analysis/live";
import type { OunceQuote } from "../core/market-data/types";
import type { WsLike } from "../core/market-data/providers/provider-interface";

const ALLOWED = "https://daryagold.com/market/demo/mazaneh";
const wsF = (u: string) => new WebSocket(u) as unknown as WsLike;
const noAccount = { portfolioValue: null, blockedAmount: null, margin: null, volume: null, displayedSpreadLines: null };

describe("FeedHub", () => {
  it("no keys ⇒ nothing connects, status says NOT_CONFIGURED, keys never exposed", async () => {
    const kv = new TypedStore(new MemoryBackend());
    const hub = new FeedHub({ kv, ws: () => { throw new Error("must not connect"); }, record: async () => undefined });
    await hub.ensure();
    const s = hub.status();
    expect(s.xau.liveLabel).toBe(false);
    expect(s.xau.blocks).toEqual(["NO_PROVIDER_CONFIGURED"]);
    expect(s.keysPresent).toEqual({ goldprice: false, tiingo: false, talasanj: false });
    expect(s.toggles.okxIndex).toBe(false);
    expect(s.reference.state).toBe("OFF");
    expect(s.fx.modelRateType).toBeNull();
    expect(s.fx.noteFa).toMatch(/تتر \(USDT\) نرخ دلار نیست/);
  });

  it("with a FIXTURE goldprice-like server: one connection, events of the selected source recorded with the PUBLISH time, key not in the public status", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.on("listening", () => r()));
    const pub = Date.now() - 700;
    wss.on("connection", (s) => s.on("message", (m) => {
      const j = JSON.parse(m.toString()) as { action: string };
      if (j.action === "auth") s.send(JSON.stringify({ type: "welcome", limits: { max_symbols: 3 } }));
      if (j.action === "subscribe") {
        s.send(JSON.stringify({ type: "subscribed", symbols: ["XAU-USD-SPOT"] }));
        s.send(JSON.stringify({ type: "tick", symbol: "XAU-USD-SPOT", price: "3601.25", computed_at: new Date(pub).toISOString() }));
      }
    }));
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    const kv = new TypedStore(new MemoryBackend());
    await kv.write(FEED_KEYS.sourceKeys, { goldprice: "FIXTURE-SECRET-KEY" });
    const recorded: OunceQuote[] = [];
    const hub = new FeedHub({ kv, ws: () => wsF(url), record: async (q) => void recorded.push(q) });
    await hub.ensure();
    await hub.ensure();
    const t0 = Date.now();
    while (!recorded.length && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 10));
    expect(hub.goldprice.socketsCreated).toBe(1);
    expect(recorded[0]).toMatchObject({ sourceId: "goldprice.dev/XAU-USD-SPOT", price: 3601.25, updatedAtUtcMs: pub });
    expect(recorded[0]!.receivedAtUtcMs).toBeGreaterThan(pub);
    const st = hub.status();
    expect(JSON.stringify(st)).not.toContain("FIXTURE-SECRET-KEY");
    expect(st.keysPresent.goldprice).toBe(true);
    expect(st.xau.liveLabel).toBe(false); // one tick ⇒ quality UNVERIFIED ⇒ never "live"
    expect(st.xau.blocks).toContain("QUALITY_UNVERIFIED");
    hub.goldprice.stop();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  });
});

describe("handler wiring", () => {
  it("GET_FEEDS answers only the demo page; GET_OUNCE falls back to the labelled 30 s source when no feed is live; GET_ANALYSIS marks the 30 s source non-operational", async () => {
    const kv = new TypedStore(new MemoryBackend());
    const feeds = new FeedHub({ kv, ws: () => { throw new Error("no"); }, record: async () => undefined });
    const factory = new IDBFactory();
    const handle = createHandler({ kv, feeds, fetchJson: async () => ({ status: 200, json: { symbol: "XAU", currency: "USD", price: 3600.5, updatedAt: new Date(Date.now() - 3000).toISOString() } }), openDb: () => HistoryDb.open(factory) });
    expect(await handle({ type: "GET_FEEDS" }, "https://daryagold.com/market/mazaneh")).toEqual({ ok: false, error: "sender URL not allowed" });
    const f = await handle({ type: "GET_FEEDS" }, ALLOWED);
    expect(f.ok && "feeds" in f && f.feeds.xau.liveLabel).toBe(false);
    const o = await handle({ type: "GET_OUNCE" }, ALLOWED);
    expect(o.ok && "ounce" in o && o.ounce.quote?.sourceId).toBe("gold-api.com/XAU");
    const a = await handle({ type: "GET_ANALYSIS", account: noAccount }, ALLOWED);
    if (!a.ok || !("analysis" in a)) throw new Error("no analysis");
    expect(a.analysis.feed).toBeNull();
    expect(a.analysis.decision.autoTradeEligible).toBe(false);
  });
  it("liveAnalysis: a blocked real-time feed adds a Persian rejection and forbids automatic eligibility", () => {
    const a = liveAnalysis({ ounce: [], mazaneh: [] }, noAccount, Date.now(), { feed: { signalsAllowed: false, blocksFa: ["منبع لحظه‌ای وصل نیست"] } });
    expect(a.decision.autoTradeEligible).toBe(false);
  });
});

describe("panel source / FX sections (feedLines)", () => {
  it("never says live without the feed gate; shows missing upstream timestamp and FX type honestly", async () => {
    const kv = new TypedStore(new MemoryBackend());
    const hub = new FeedHub({ kv, ws: () => { throw new Error("no"); }, record: async () => undefined });
    await hub.ensure();
    const [xau, fx] = feedLines(hub.status());
    expect(xau!.ok).toBe(false);
    expect(xau!.lines[0]).toMatch(/^وضعیت: غیرزنده — هیچ منبع لحظه‌ای پیکربندی نشده/);
    expect(xau!.lines.join(" ")).toMatch(/منبع ثانویه: فعال نیست/);
    expect(fx!.lines[0]).toMatch(/انتخاب نشده — مدل بدون ارز/);
    expect(feedLines(null)[0]!.lines[0]).toMatch(/دریافت نشد/);
  });
});
