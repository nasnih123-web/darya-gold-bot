/**
 * Secondary, independent XAU/USD source: Tiingo FX top-of-book WebSocket (XAUUSD) — CANDIDATE,
 * NOT VERIFIED (no key was used). Protocol from https://www.tiingo.com/documentation/websockets/forex
 * (read 2026-12-23):
 *
 *   wss://api.tiingo.com/fx
 *   → {"eventName":"subscribe","authorization":"<token>","eventData":{"thresholdLevel":4,"tickers":["xauusd"]}}
 *   ← {"messageType":"I", …}  (subscription info)        ← {"messageType":"H"} (heartbeat)
 *   ← {"service":"fx","messageType":"A","data":["Q","xauusd","<ISO datetime>",bidSize,bid,mid,askSize,ask]}
 *
 * Tiingo states the free plan includes the firehose (personal/internal use; commercial $50/mo).
 * Timestamps: the quote datetime is "the datetime this quote … came in" at Tiingo — the only provider
 * time in the message. It is stored as sourceTimestampUtcMs and, because Tiingo publishes no separate
 * publication time, also as publishedAtUtcMs (documented equality, never the receive time). Bid/ask are
 * real top-of-book sides. The token travels in the first frame, never in the URL.
 */
import { parseDecimal, parseIsoUtc, type RawQuote } from "./provider-interface";
import { WsProvider, type FrameResult, type WsProviderOptions } from "./ws-provider";

export const TIINGO_FX_WS_URL = "wss://api.tiingo.com/fx";
export const TIINGO_REST_TOP = "https://api.tiingo.com/tiingo/fx/top?tickers=xauusd";

export class TiingoFxProvider extends WsProvider {
  readonly sourceId = "tiingo/fx/xauusd";
  readonly displayName = "Tiingo FX (WebSocket, XAUUSD)";
  readonly symbol = "XAUUSD";
  protected readonly url: string;

  constructor(
    private readonly token: () => string | null,
    opts: WsProviderOptions & { url?: string },
  ) {
    super({ heartbeatTimeoutMs: 60_000, pingEveryMs: 0, ...opts });
    this.url = opts.url ?? TIINGO_FX_WS_URL;
  }

  protected override configured(): boolean {
    const k = this.token();
    return typeof k === "string" && k.trim().length > 0;
  }

  protected onOpenFrames(): string[] {
    return [JSON.stringify({ eventName: "subscribe", authorization: (this.token() ?? "").trim(), eventData: { thresholdLevel: 4, tickers: ["xauusd"] } })];
  }

  protected override snapshotRequest(): { url: string; headers: Record<string, string> } | null {
    const k = this.token();
    return k ? { url: TIINGO_REST_TOP, headers: { Authorization: `Token ${k.trim()}` } } : null;
  }

  protected override parseSnapshot(json: unknown): RawQuote | null {
    const r = Array.isArray(json) ? (json[0] as Record<string, unknown> | undefined) : undefined;
    if (!r) return null;
    const bid = parseDecimal(r["bidPrice"]);
    const ask = parseDecimal(r["askPrice"]);
    const mid = parseDecimal(r["midPrice"]) ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null);
    if (mid === null) return null;
    const t = parseIsoUtc(r["quoteTimestamp"]);
    return { symbol: "XAUUSD", price: mid, bid, ask, sourceTimestampUtcMs: t, publishedAtUtcMs: t, providerStale: false, snapshot: true };
  }

  protected onFrame(frame: unknown): FrameResult[] {
    if (typeof frame !== "object" || frame === null) return [{ kind: "ignore" }];
    const f = frame as Record<string, unknown>;
    const mt = f["messageType"];
    if (mt === "I") return [{ kind: "state", state: "LIVE" }];
    if (mt === "E") return [{ kind: "terminal", error: `tiingo error ${JSON.stringify(f["response"] ?? "").slice(0, 120)}` }];
    if (mt !== "A" || !Array.isArray(f["data"])) return [{ kind: "ignore" }];
    const d = f["data"] as unknown[];
    if (d[0] !== "Q" || String(d[1]).toLowerCase() !== "xauusd") return [{ kind: "ignore" }];
    const bid = parseDecimal(d[4]);
    const ask = parseDecimal(d[7]);
    const mid = parseDecimal(d[5]) ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null);
    if (mid === null || mid < 500 || mid > 20_000) return [{ kind: "ignore" }];
    const t = parseIsoUtc(d[2]);
    return [{ kind: "state", state: "LIVE" }, { kind: "quotes", quotes: [{ symbol: "XAUUSD", price: mid, bid, ask, sourceTimestampUtcMs: t, publishedAtUtcMs: t, providerStale: false, snapshot: false }] }];
  }
}
