/**
 * goldprice.dev XAU-USD-SPOT WebSocket provider — CANDIDATE, NOT VERIFIED (see
 * docs/reports/REALTIME_SOURCE_BENCHMARK.md). Protocol from https://goldprice.dev/docs/stream
 * (read 2026-12-23):
 *
 *   wss://api.goldprice.dev/v1/stream
 *   → {"action":"auth","api_key":"…"}                (first frame; key never in the URL)
 *   ← {"type":"welcome","tier":…,"limits":{"max_symbols":n}}
 *   → {"action":"subscribe","symbols":["XAU-USD-SPOT"]}
 *   ← {"type":"subscribed","symbols":[…]}
 *   ← {"type":"tick","symbol":"XAU-USD-SPOT","price":"3312.45","computed_at":"…Z","conf"?, "is_stale"?}
 *   ← {"type":"state","state":"available|unavailable|closed","reason":…,"next_open"?}
 *   ← {"type":"heartbeat"} (~20 s when no tick)   → {"action":"ping"} ← {"type":"pong"}
 *   ← {"type":"error","code":"unauthenticated|plan_gated|invalid_symbol|too_many_symbols|too_many_connections|quota_exceeded"}
 *   close 4401 (auth) / 4403 (plan or rejected origin) — terminal; 4429 — quota (terminal) or connection cap.
 *
 * Timestamps: a WS tick carries ONLY `computed_at` (the provider's computation time, second resolution
 * in the documented example). It is stored as publishedAtUtcMs. The upstream `source_timestamp` is not in
 * WS ticks (only in REST `?include=sources`), so sourceTimestampUtcMs is null and flagged
 * SOURCE_TIMESTAMP_MISSING on every live tick. XAU spot has no bid/ask (single composite price: the
 * median of seven corrected venues per https://goldprice.dev/methodology). Streaming needs the Plus
 * ($39/mo) or Pro plan; Free/keyless REST is 15 min delayed. Whether the server accepts a
 * chrome-extension:// Origin with a valid key is UNVERIFIED (no key was used).
 */
import { parseDecimal, parseIsoUtc, type RawQuote } from "./provider-interface";
import { WsProvider, type FrameResult, type WsProviderOptions } from "./ws-provider";

export const GOLDPRICE_WS_URL = "wss://api.goldprice.dev/v1/stream";
export const GOLDPRICE_REST_URL = "https://api.goldprice.dev/v1/prices?symbol=XAU-USD-SPOT&include=sources";
export const GOLDPRICE_SYMBOL = "XAU-USD-SPOT";

export class GoldpriceProvider extends WsProvider {
  readonly sourceId = "goldprice.dev/XAU-USD-SPOT";
  readonly displayName = "goldprice.dev (WebSocket, Plus/Pro)";
  readonly symbol = GOLDPRICE_SYMBOL;
  protected readonly url: string;
  protected override readonly terminalCloseCodes = [4401, 4403, 4429];

  constructor(
    private readonly apiKey: () => string | null,
    opts: WsProviderOptions & { url?: string },
  ) {
    super({ heartbeatTimeoutMs: 45_000, pingEveryMs: 20_000, ...opts });
    this.url = opts.url ?? GOLDPRICE_WS_URL;
  }

  protected override configured(): boolean {
    const k = this.apiKey();
    return typeof k === "string" && k.trim().length > 0;
  }

  protected onOpenFrames(): string[] {
    return [JSON.stringify({ action: "auth", api_key: (this.apiKey() ?? "").trim() })];
  }

  protected override pingFrame(): string {
    return JSON.stringify({ action: "ping" });
  }

  protected override snapshotRequest(): { url: string; headers: Record<string, string> } | null {
    const k = this.apiKey();
    return k ? { url: GOLDPRICE_REST_URL, headers: { "X-API-Key": k.trim() } } : null;
  }

  protected override parseSnapshot(json: unknown): RawQuote | null {
    const j = json as { symbols?: { price?: unknown; computed_at?: unknown; is_stale?: unknown; sources?: { source_timestamp?: unknown }[] }[] } | null;
    const s = j?.symbols?.[0];
    const price = parseDecimal(s?.price);
    if (!s || price === null) return null;
    return { symbol: GOLDPRICE_SYMBOL, price, bid: null, ask: null, sourceTimestampUtcMs: parseIsoUtc(s.sources?.[0]?.source_timestamp), publishedAtUtcMs: parseIsoUtc(s.computed_at), providerStale: s.is_stale === true, snapshot: true };
  }

  protected onFrame(frame: unknown): FrameResult[] {
    if (typeof frame !== "object" || frame === null) return [{ kind: "ignore" }];
    const f = frame as Record<string, unknown>;
    switch (f["type"]) {
      case "welcome":
        return [{ kind: "send", frames: [JSON.stringify({ action: "subscribe", symbols: [GOLDPRICE_SYMBOL] })] }];
      case "subscribed":
        return [{ kind: "state", state: "LIVE" }];
      case "tick": {
        if (f["symbol"] !== GOLDPRICE_SYMBOL) return [{ kind: "ignore" }];
        const price = parseDecimal(f["price"]);
        if (price === null || price < 500 || price > 20_000) return [{ kind: "ignore" }];
        const q: RawQuote = {
          symbol: GOLDPRICE_SYMBOL,
          price,
          // Documented: XAU spot ticks carry a single price; sides are never synthesised.
          bid: parseDecimal(f["bid"]),
          ask: parseDecimal(f["ask"]),
          sourceTimestampUtcMs: null,
          publishedAtUtcMs: parseIsoUtc(f["computed_at"]),
          providerStale: f["is_stale"] === true,
          snapshot: false,
        };
        return [{ kind: "state", state: "LIVE" }, { kind: "quotes", quotes: [q] }];
      }
      case "state": {
        const st = f["state"];
        if (st === "closed") return [{ kind: "state", state: "MARKET_CLOSED", note: String(f["next_open"] ?? "") }];
        if (st === "unavailable") return [{ kind: "state", state: "DISCONNECTED", note: String(f["reason"] ?? "") }];
        return [{ kind: "ignore" }];
      }
      case "error": {
        const code = String(f["code"] ?? "");
        if (["unauthenticated", "plan_gated", "quota_exceeded", "invalid_symbol"].includes(code)) return [{ kind: "terminal", error: `goldprice.dev error ${code}` }];
        return [{ kind: "ignore" }]; // too_many_connections: server closes 4429 → terminal by close code
      }
      default:
        return [{ kind: "ignore" }]; // heartbeat / pong
    }
  }
}
