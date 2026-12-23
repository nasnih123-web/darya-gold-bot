// 1.2 feed wiring: owner switch for the key-less OKX index, Talasanj reference section with its required
// attribution link, and the popup's read-only access. FIXTURE values only; no real provider, no real key.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { FeedHub, FEED_KEYS } from "../extension/background/feeds";
import { createHandler, EXTENSION_PAGE_REQUESTS } from "../extension/background/handler";
import { HistoryDb } from "../storage/history-db";
import { MemoryBackend, TypedStore } from "../storage/kv";
import { feedLines } from "../extension/panel/feeds-view";
import type { StreamFetch } from "../core/market-data/providers/talasanj";

const EXT = "chrome-extension://fixtureid/";

describe("1.2 FeedHub sources", () => {
  it("OKX index stays off until the owner switches it on; then exactly one socket is opened", async () => {
    const kv = new TypedStore(new MemoryBackend());
    const urls: string[] = [];
    const ws = (u: string) => {
      urls.push(u);
      return { readyState: 0, send() {}, close() {}, onopen: null, onmessage: null, onclose: null, onerror: null };
    };
    const hub = new FeedHub({ kv, ws, record: async () => undefined });
    await hub.ensure();
    expect(urls).toEqual([]);
    await kv.write(FEED_KEYS.sourceToggles, { okxIndex: true });
    await hub.reload();
    await hub.ensure();
    await hub.ensure();
    expect(urls).toEqual(["wss://ws.okx.com:8443/ws/v5/public"]);
    expect(hub.status().toggles.okxIndex).toBe(true);
    hub.okx.stop();
  });

  it("Talasanj key ⇒ reference stream; the panel shows it as reference only, with the attribution link", async () => {
    const kv = new TypedStore(new MemoryBackend());
    await kv.write(FEED_KEYS.sourceKeys, { talasanj: "FIXTURE" });
    const payload = { updated_at: "2026-12-23T18:28:28.000Z", unit: "toman", prices: { ounce: { price: 3621.69 }, mazaneh: { price: 107735000 }, usd: { price: 287700, updated_at: "2026-12-23T17:35:04.000Z" } } };
    const open: StreamFetch = (_u, _h, onChunk) => {
      onChunk(`event: prices\ndata: ${JSON.stringify(payload)}\n\n`);
      return new Promise(() => undefined);
    };
    const hub = new FeedHub({ kv, ws: () => { throw new Error("no ws"); }, streamFetch: open, record: async () => undefined });
    await hub.ensure();
    const s = hub.status();
    expect(s.keysPresent.talasanj).toBe(true);
    expect(JSON.stringify(s)).not.toContain("FIXTURE\"");
    expect(s.reference).toMatchObject({ state: "LIVE", ounceUsd: 3621.69, mazanehToman: 107735000, usdToman: 287700 });
    // The Talasanj ounce is never the analysed XAU source.
    expect(s.xau.selected).toBeNull();
    // Its «دلار تهران» is visible but typed UNKNOWN (never the model's rate).
    expect(hub.fxSeries()).toEqual([]);
    const sec = feedLines(s).find((x) => x.title.includes("طلاسنج"));
    expect(sec?.links).toEqual([{ text: "قیمت‌ها از طلاسنج", url: "https://talasanj.info" }]);
    expect(sec?.ok).toBe(false);
    hub.talasanj.stop();
  });
});

describe("1.2 popup access to the service worker", () => {
  it("extension pages may only make read-only status requests", async () => {
    expect([...EXTENSION_PAGE_REQUESTS]).toEqual(["GET_FEEDS", "PAPER_LIST"]);
    const factory = new IDBFactory();
    const kv = new TypedStore(new MemoryBackend());
    const feeds = new FeedHub({ kv, ws: () => { throw new Error("no ws"); }, record: async () => undefined });
    const h = createHandler({ kv, feeds, extensionOrigin: EXT, fetchJson: async () => ({ status: 500, json: null }), openDb: () => HistoryDb.open(factory) });
    expect((await h({ type: "GET_FEEDS" }, `${EXT}popup.html`)).ok).toBe(true);
    expect(await h({ type: "EXEC_LOAD" }, `${EXT}popup.html`)).toEqual({ ok: false, error: "sender URL not allowed" });
    expect(await h({ type: "GET_FEEDS" }, "https://evil.example/")).toEqual({ ok: false, error: "sender URL not allowed" });
    expect(await h({ type: "GET_FEEDS" }, "chrome-extension://otherid/popup.html")).toEqual({ ok: false, error: "sender URL not allowed" });
  });
});
