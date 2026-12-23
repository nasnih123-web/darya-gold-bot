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
import { reconcileGenericScripts } from "./site-scripts";
import { SITES_KEYS } from "../../sites/registry";
import { isGenericSiteConfig, type GenericSiteConfig } from "../../sites/generic-adapter";
import { CopierLink } from "./copier-link";
import { COPIER_KEYS, DEFAULT_COPIER_CONFIG, isCopierCommand, isCopierConfig, isCopierMsg } from "../../core/copier/state";
import { hiResNow } from "../../core/copier/protocol";
import type { LatencyRecord } from "../../core/copier/latency";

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

// 1.3 TRADE COPIER: the only connection to the LOCAL relay (ws://127.0.0.1:<port> from the pairing code).
const copier = new CopierLink({
  ws: (url) => new WebSocket(url) as unknown as WsLike,
  now: hiResNow,
  getConfig: async () => (await kv.read(COPIER_KEYS.config, isCopierConfig)) ?? DEFAULT_COPIER_CONFIG,
  writeLink: (st) => kv.write(COPIER_KEYS.link, st),
  appendLatency: async (r) => {
    const list = (await kv.read(COPIER_KEYS.latency, (x: unknown): x is LatencyRecord[] => Array.isArray(x))) ?? [];
    await kv.write(COPIER_KEYS.latency, [...list, r].slice(-200));
  },
  sendToTab: async (tabId, m) => {
    await chrome.tabs.sendMessage(tabId, m);
  },
  setBadge: (text, color) => {
    void chrome.action.setBadgeText({ text }).catch(() => undefined);
    void chrome.action.setBadgeBackgroundColor({ color }).catch(() => undefined);
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
});
void copier.reload();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (COPIER_KEYS.config in changes) void copier.reload();
  if (COPIER_KEYS.command in changes) {
    void kv.read(COPIER_KEYS.command, isCopierCommand).then((c) => {
      if (c?.cmd === "RESET") void copier.clearHalt();
    });
  }
});

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (isCopierMsg(msg)) {
    void copier.onPageMessage(msg, sender.tab?.id).then(sendResponse);
    return true;
  }
  void handle(msg, sender.url ?? sender.tab?.url).then(sendResponse);
  return true; // async response
});

// 1.2: owner-added generic sites — keep the observation-only script registered exactly for the sites the
// owner added AND whose origin permission the owner granted (runtime, per origin).
async function reconcileSites(): Promise<void> {
  const sites = (await kv.read(SITES_KEYS.sites, (x: unknown): x is GenericSiteConfig[] => Array.isArray(x) && x.every(isGenericSiteConfig))) ?? [];
  await reconcileGenericScripts(sites, {
    getRegistered: () => chrome.scripting.getRegisteredContentScripts(),
    register: (s) => chrome.scripting.registerContentScripts(s),
    unregister: (ids) => chrome.scripting.unregisterContentScripts({ ids }),
    hasPermission: (origin) => chrome.permissions.contains({ origins: [`${origin}/*`] }),
  });
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && SITES_KEYS.sites in changes) void reconcileSites().catch(() => undefined);
});
chrome.permissions.onAdded.addListener(() => void reconcileSites().catch(() => undefined));
chrome.permissions.onRemoved.addListener(() => void reconcileSites().catch(() => undefined));
chrome.runtime.onStartup.addListener(() => void reconcileSites().catch(() => undefined));
chrome.runtime.onInstalled.addListener(() => void reconcileSites().catch(() => undefined));
