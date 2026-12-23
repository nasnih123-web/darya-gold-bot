/**
 * FX source adapters (spec §4.1). Findings and evidence: docs/reports/REALTIME_SOURCE_BENCHMARK.md.
 *
 *  - Navasan (https://www.navasan.net/api/webserviceguide/): HTTP JSON, key REQUIRED and documented only
 *    as a QUERY-STRING parameter (`?api_key=`) on `http://api.navasan.tech`. The HTTPS host answers
 *    (401 for an invalid key, measured 2026-12-23), so only HTTPS may be used; the key in the URL can
 *    still end up in proxy/server logs ⇒ flagged KEY_IN_QUERY_STRING and NOT enabled by default.
 *    Values are strings; `timestamp` is Unix seconds (provider update time). Unit: TOMAN is inferred from
 *    the documented example (usd_sell "11290" in 1398) — flagged UNIT_INFERRED until checked with a key.
 *    No WebSocket; the update cadence is not documented (UNVERIFIED).
 *  - Wallex (https://developers.wallex.ir/docs/socket-intro): PUBLIC Centrifugo WebSocket, no key;
 *    channel `public:USDTTMN@trade`, each trade with price (TOMAN) and timestamp (1 s resolution measured
 *    in the sandbox). This is the USDT rate on one crypto exchange — an FX PROXY, never "the dollar".
 */
import { parseDecimal, parseIsoUtc, type RawQuote } from "../providers/provider-interface";
import { WsProvider, type FrameResult, type WsProviderOptions } from "../providers/ws-provider";
import type { FxRate, FxRateType, FxSide } from "./fx-rate";

export const NAVASAN_HTTPS_LATEST = "https://api.navasan.tech/latest/";

export const NAVASAN_ITEMS: Readonly<Record<string, { type: FxRateType; side: FxSide; symbol: FxRate["symbol"]; market: string }>> = {
  usd_sell: { type: "FREE_MARKET_CASH", side: "SELL", symbol: "USD/IRR", market: "Tehran free market (Navasan usd_sell)" },
  usd_buy: { type: "FREE_MARKET_CASH", side: "BUY", symbol: "USD/IRR", market: "Tehran free market (Navasan usd_buy)" },
  usd_farda_sell: { type: "FREE_MARKET_FARDA", side: "SELL", symbol: "USD/IRR", market: "Tehran farda (Navasan usd_farda_sell)" },
  usd_farda_buy: { type: "FREE_MARKET_FARDA", side: "BUY", symbol: "USD/IRR", market: "Tehran farda (Navasan usd_farda_buy)" },
  mex_usd_sell: { type: "SARAFI_MELLI", side: "SELL", symbol: "USD/IRR", market: "Sarafi Melli (Navasan mex_usd_sell)" },
  mex_usd_buy: { type: "SARAFI_MELLI", side: "BUY", symbol: "USD/IRR", market: "Sarafi Melli (Navasan mex_usd_buy)" },
  usdt: { type: "USDT_EXCHANGE", side: "LAST_TRADE", symbol: "USDT/IRR", market: "USDT (Navasan aggregate)" },
};

export const NAVASAN_FLAGS = ["KEY_IN_QUERY_STRING", "UNIT_INFERRED", "CADENCE_UNVERIFIED"] as const;

/** Parses one item of a Navasan /latest response. Unknown items are refused (never guessed). */
export function parseNavasanItem(json: unknown, item: string, receivedAtUtcMs: number): FxRate | null {
  const meta = NAVASAN_ITEMS[item];
  if (!meta || typeof json !== "object" || json === null) return null;
  const row = (json as Record<string, unknown>)[item] as Record<string, unknown> | undefined;
  if (!row) return null;
  const value = parseDecimal(row["value"]);
  const ts = typeof row["timestamp"] === "number" && Number.isFinite(row["timestamp"]) ? (row["timestamp"] as number) * 1000 : null;
  if (value === null) return null;
  return { symbol: meta.symbol, market: meta.market, rateType: meta.type, side: meta.side, value, unit: "TOMAN", sourceId: `navasan/${item}`, publishedAtUtcMs: ts, receivedAtUtcMs };
}

export const WALLEX_WS_URL = "wss://api.wallex.ir/connection/websocket";

/** Wallex USDT/TOMAN trades (public WebSocket). Emits RawQuote; map with `wallexToFx`. */
export class WallexUsdtProvider extends WsProvider {
  readonly sourceId = "wallex/USDTTMN@trade";
  readonly displayName = "Wallex USDT/TMN (WebSocket عمومی — نرخ تتر)";
  readonly symbol = "USDT/TMN";
  protected readonly url: string;
  private id = 0;

  constructor(opts: WsProviderOptions & { url?: string }) {
    super({ heartbeatTimeoutMs: 75_000, pingEveryMs: 0, ...opts });
    this.url = opts.url ?? WALLEX_WS_URL;
  }

  protected onOpenFrames(): string[] {
    this.id = 0;
    return [JSON.stringify({ id: ++this.id, connect: {} }), JSON.stringify({ id: ++this.id, subscribe: { channel: "public:USDTTMN@trade" } })];
  }

  protected onFrame(frame: unknown): FrameResult[] {
    if (typeof frame !== "object" || frame === null) return [{ kind: "ignore" }];
    const f = frame as Record<string, unknown>;
    if (Object.keys(f).length === 0) return [{ kind: "send", frames: ["{}"] }]; // Centrifugo ping → pong
    if (f["id"] === 2 && "subscribe" in f) return [{ kind: "state", state: "LIVE" }];
    if ("error" in f) return [{ kind: "terminal", error: `wallex error ${JSON.stringify(f["error"]).slice(0, 100)}` }];
    const d = ((f["push"] as Record<string, unknown> | undefined)?.["pub"] as Record<string, unknown> | undefined)?.["data"] as Record<string, unknown> | undefined;
    if (!d) return [{ kind: "ignore" }];
    const price = parseDecimal(d["price"]);
    if (price === null) return [{ kind: "ignore" }];
    const t = parseIsoUtc(d["timestamp"]);
    const q: RawQuote = { symbol: "USDT/TMN", price, bid: null, ask: null, sourceTimestampUtcMs: t, publishedAtUtcMs: t, providerStale: false, snapshot: false };
    return [{ kind: "state", state: "LIVE" }, { kind: "quotes", quotes: [q] }];
  }
}

export function wallexToFx(e: { price: number; publishedAtUtcMs: number | null; receivedAtUtcMs: number }): FxRate {
  return { symbol: "USDT/IRR", market: "Wallex USDTTMN trades", rateType: "USDT_EXCHANGE", side: "LAST_TRADE", value: e.price, unit: "TOMAN", sourceId: "wallex/USDTTMN@trade", publishedAtUtcMs: e.publishedAtUtcMs, receivedAtUtcMs: e.receivedAtUtcMs };
}
