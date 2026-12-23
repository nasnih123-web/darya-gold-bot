/**
 * MV3 service worker entry. Wires chrome.* APIs to the testable handler.
 * Network access: the public ounce endpoint (host_permissions), and — only when the owner configured
 * them — the real-time market-data WebSockets/snapshots (goldprice.dev, Tiingo) and the public Wallex
 * USDT WebSocket. No request is ever made to DaryaGold's private/hidden APIs.
 */
import { createHandler } from "./handler";
import { ChromeStorageBackend, TypedStore } from "../../storage/kv";
import { HistoryDb } from "../../storage/history-db";
import { FEED_KEYS, FeedHub } from "./feeds";
import type { WsLike } from "../../core/market-data/providers/provider-interface";

const kv = new TypedStore(new ChromeStorageBackend());
let dbp: Promise<HistoryDb> | null = null;
const db = () => (dbp ??= HistoryDb.open());
// Real-time XAU / FX feeds over WebSocket (keys entered by the owner in the popup, chrome.storage.local).
// MV3: WebSocket traffic keeps the worker alive (Chrome ≥ 116); see ws-provider.ts for the restart path.
const feeds = new FeedHub({
  kv,
  ws: (url) => new WebSocket(url) as unknown as WsLike,
  snapshotFetch: async (url, headers) => {
    const r = await fetch(url, { headers, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
    let json: unknown = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json };
  },
  // Talasanj SSE (key in the Authorization header, never in the URL), read as a stream.
  streamFetch: async (url, headers, onChunk, signal) => {
    const r = await fetch(url, { headers, signal, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
    if (!r.ok || !r.body) return { status: r.status };
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      onChunk(dec.decode(value, { stream: true }));
    }
    return { status: r.status };
  },
  record: async (q) => {
    await (await db()).addOunce(q);
  },
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (FEED_KEYS.sourceKeys in changes || FEED_KEYS.fxConfig in changes || FEED_KEYS.sourceToggles in changes)) void feeds.reload().then(() => feeds.ensure());
});

const handle = createHandler({
  kv,
  feeds,
  extensionOrigin: chrome.runtime.getURL(""),
  fetchJson: async (url) => {
    const r = await fetch(url, { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
    let json: unknown = null;
    try {
      json = await r.json();
    } catch {
      json = null;
    }
    return { status: r.status, json };
  },
  openDb: db,
});

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  void handle(msg, sender.url ?? sender.tab?.url).then(sendResponse);
  return true; // async response
});
