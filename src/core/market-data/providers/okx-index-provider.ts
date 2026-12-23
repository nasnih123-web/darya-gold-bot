/**
 * OKX public index ticker for XAU-USD over WebSocket — no API key, no paid plan (1.2).
 *
 * Protocol (OKX API v5 docs, "Index tickers channel", read 2026-12-24):
 *   wss://ws.okx.com:8443/ws/v5/public
 *   → {"op":"subscribe","args":[{"channel":"index-tickers","instId":"XAU-USD"}]}
 *   ← {"event":"subscribe","arg":{…},"connId":"…"}                         (ack)
 *   ← {"arg":{"channel":"index-tickers","instId":"XAU-USD"},"data":[{"instId":"XAU-USD","idxPx":"3621.48",…,"ts":"1798059500261"}]}
 *   ← {"event":"error","code":"…","msg":"…"}                                (terminal)
 *   → "ping" (plain text) ← "pong" (plain text; not JSON, only resets the heartbeat watchdog)
 *   Push: every 100 ms if the index changed, otherwise once a minute.
 *
 * What the number IS: OKX's composite XAU/USD index — a weighted blend of several spot-gold references
 * (at the time of reading: Pyth, dxFeed, OKX TradFi, Hyperliquid oracle, Binance index, OKX perp; see
 * GET /api/v5/market/index-components?index=XAU-USD). It is NOT a single venue's executable quote and
 * has NO bid/ask. It is real spot-gold-derived (not tokenized gold such as XAUT/PAXG).
 *
 * Timestamps: `ts` is OKX's index update time (ms). It is the only provider time and is stored as both
 * sourceTimestampUtcMs and publishedAtUtcMs (documented equality, never the receive time).
 *
 * Measured from the Hark SANDBOX (US network, 2026-12-23 21:00 UTC, 100 s): 593 events, 328 price
 * changes, median gap between changes 231 ms (p90 580 ms, max 1.5 s), receive − ts median 30 ms.
 * Not measured from Iran. Terms: OKX API Agreement §9.4 — market data for the user's own personal,
 * non-commercial use, no redistribution; OKX restricts some jurisdictions, so the OWNER must enable this
 * source in the popup after confirming they may use it (off by default).
 */
import { parseDecimal, type RawQuote } from "./provider-interface";
import { WsProvider, type FrameResult, type WsProviderOptions } from "./ws-provider";

export const OKX_WS_URL = "wss://ws.okx.com:8443/ws/v5/public";
export const OKX_INDEX_REST = "https://www.okx.com/api/v5/market/index-tickers?instId=XAU-USD";
export const OKX_INST = "XAU-USD";

/** Parses one index-tickers row (also used for the REST snapshot). */
export function parseOkxIndexRow(row: unknown): RawQuote | null {
  if (typeof row !== "object" || row === null) return null;
  const r = row as Record<string, unknown>;
  if (r["instId"] !== OKX_INST) return null;
  const px = parseDecimal(r["idxPx"]);
  if (px === null || px < 500 || px > 20_000) return null;
  const tsRaw = typeof r["ts"] === "string" && /^\d{12,14}$/.test(r["ts"]) ? Number(r["ts"]) : null;
  return { symbol: "XAUUSD", price: px, bid: null, ask: null, sourceTimestampUtcMs: tsRaw, publishedAtUtcMs: tsRaw, providerStale: false, snapshot: false };
}

export class OkxIndexProvider extends WsProvider {
  readonly sourceId = "okx/index-tickers/XAU-USD";
  readonly displayName = "OKX شاخص XAU-USD (WebSocket عمومی، بدون کلید)";
  readonly symbol = "XAUUSD";
  protected readonly url: string;

  constructor(
    private readonly enabled: () => boolean,
    opts: WsProviderOptions & { url?: string },
  ) {
    // Index pushes at least once a minute even when unchanged; ping every 20 s keeps the socket (and the MV3 worker) alive.
    super({ heartbeatTimeoutMs: 70_000, pingEveryMs: 20_000, ...opts });
    this.url = opts.url ?? OKX_WS_URL;
  }

  protected override configured(): boolean {
    return this.enabled();
  }

  protected onOpenFrames(): string[] {
    return [JSON.stringify({ op: "subscribe", args: [{ channel: "index-tickers", instId: OKX_INST }] })];
  }

  protected override pingFrame(): string {
    return "ping";
  }

  protected override snapshotRequest(): { url: string; headers: Record<string, string> } | null {
    return { url: OKX_INDEX_REST, headers: {} };
  }

  protected override parseSnapshot(json: unknown): RawQuote | null {
    const d = (json as { code?: unknown; data?: unknown } | null) ?? null;
    if (!d || d.code !== "0" || !Array.isArray(d.data)) return null;
    const q = parseOkxIndexRow(d.data[0]);
    return q ? { ...q, snapshot: true } : null;
  }

  protected onFrame(frame: unknown): FrameResult[] {
    if (typeof frame !== "object" || frame === null) return [{ kind: "ignore" }];
    const f = frame as Record<string, unknown>;
    if (f["event"] === "subscribe") return [{ kind: "state", state: "LIVE" }];
    if (f["event"] === "error") return [{ kind: "terminal", error: `okx error ${String(f["code"] ?? "")} ${String(f["msg"] ?? "").slice(0, 100)}`.trim() }];
    const arg = f["arg"] as Record<string, unknown> | undefined;
    if (!arg || arg["channel"] !== "index-tickers" || !Array.isArray(f["data"])) return [{ kind: "ignore" }];
    const quotes = (f["data"] as unknown[]).map(parseOkxIndexRow).filter((q): q is RawQuote => q !== null);
    return quotes.length ? [{ kind: "state", state: "LIVE" }, { kind: "quotes", quotes }] : [{ kind: "ignore" }];
  }
}
