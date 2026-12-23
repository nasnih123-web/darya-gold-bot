/**
 * Talasanj (https://talasanj.info) — Iranian gold/FX web service, free with a key from the Telegram bot
 * @taalasanj_bot (1.2). REFERENCE feed only: never selected as the XAU source for lag or signals.
 *
 * From the official docs (https://talasanj.info/توسعه-دهندگان, read 2026-12-24):
 *  - GET /api/v1/prices (no key: 30 requests/day/IP, testing only) and GET /api/v1/stream (SSE, key
 *    required; free plan 2 concurrent streams; event `prices` with the /prices shape on every change;
 *    `: ping` every 25 s). Key in `Authorization: Bearer …` (the docs also accept ?key= for /stream only;
 *    this client always uses the header). Data refreshes "about every 20 s".
 *  - Terms: attribution «قیمت‌ها از طلاسنج» with a visible link to https://talasanj.info wherever the
 *    data is shown (required on the free plan); no resale; prices are approximate, "may lag a few seconds
 *    to a minute — do not rely on them to execute trades". Hence: display / cross-check only.
 *  - Items: gram18/21/24, mazaneh (toman per mithqal), coins, `usd` = «دلار تهران», `usdt`, `ounce` (USD).
 *
 * Timestamps (verified on the live no-key REST response, SANDBOX 2026-12-23 21:01–21:03 UTC):
 *  - top-level `updated_at` is the DOMESTIC update time (it stayed at 18:28Z while the ounce changed on
 *    every ~21 s poll), so it is NOT used for the ounce; the ounce has no timestamp of its own ⇒
 *    publishedAtUtcMs = null (flagged), never the receive time.
 *  - `usd.updated_at` is per item and is used as that rate's publication time.
 * Rate type: the docs call `usd` «دلار تهران» without saying cash/farda or buy/sell; the public home page
 * labels the same figure «دلار تهران (فردایی)». Because the API itself does not specify it, the rate is
 * typed UNKNOWN (never comparable with, nor usable as, a typed model rate) — the owner can see it, not
 * feed the model with it.
 */
import type { FxRate } from "../fx/fx-rate";

export const TALASANJ_STREAM_URL = "https://talasanj.info/api/v1/stream";
export const TALASANJ_ATTRIBUTION = { textFa: "قیمت‌ها از طلاسنج", url: "https://talasanj.info" } as const;

export interface TalasanjSnapshot {
  readonly receivedAtUtcMs: number;
  readonly domesticUpdatedAtUtcMs: number | null;
  readonly marketOpen: boolean | null;
  /** World ounce (USD). No provider timestamp exists for it. */
  readonly ounceUsd: number | null;
  readonly ouncePublishedAtUtcMs: null;
  /** Tehran melted-gold mazaneh, TOMAN per mithqal (Talasanj's own aggregate, approximate). */
  readonly mazanehToman: number | null;
  readonly usd: FxRate | null;
  readonly attributionStatus: string | null;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const iso = (v: unknown): number | null => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/** Parses one /prices (or stream `prices` event) payload. Unit must be toman. */
export function parseTalasanjPrices(json: unknown, receivedAtUtcMs: number): TalasanjSnapshot | null {
  if (typeof json !== "object" || json === null) return null;
  const j = json as Record<string, unknown>;
  if (j["unit"] !== "toman") return null;
  const p = (j["prices"] ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const ounce = num(p["ounce"]?.["price"]);
  const maz = num(p["mazaneh"]?.["price"]);
  const usdV = num(p["usd"]?.["price"]);
  const usd: FxRate | null =
    usdV !== null && usdV > 10_000 && usdV < 10_000_000
      ? { symbol: "USD/IRR", market: "Talasanj «دلار تهران» (نوع نقدی/فردایی و خرید/فروش در مستندات مشخص نشده)", rateType: "UNKNOWN", side: "LAST_TRADE", value: usdV, unit: "TOMAN", sourceId: "talasanj/usd", publishedAtUtcMs: iso(p["usd"]?.["updated_at"]), receivedAtUtcMs }
      : null;
  const attr = j["attribution"] as Record<string, unknown> | undefined;
  return {
    receivedAtUtcMs,
    domesticUpdatedAtUtcMs: iso(j["updated_at"]),
    marketOpen: typeof j["market_open"] === "boolean" ? (j["market_open"] as boolean) : null,
    ounceUsd: ounce !== null && ounce > 500 && ounce < 20_000 ? ounce : null,
    ouncePublishedAtUtcMs: null,
    mazanehToman: maz !== null && maz > 0 ? maz : null,
    usd,
    attributionStatus: typeof attr?.["status"] === "string" ? (attr["status"] as string) : null,
  };
}

/** Incremental Server-Sent-Events splitter (event/data lines, blank-line terminated). */
export class SseParser {
  private buf = "";
  push(chunk: string): { event: string; data: string }[] {
    this.buf += chunk.replace(/\r\n/g, "\n");
    const out: { event: string; data: string }[] = [];
    let i: number;
    while ((i = this.buf.indexOf("\n\n")) >= 0) {
      const block = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) continue; // comment / keep-alive ping
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) out.push({ event, data: data.join("\n") });
    }
    if (this.buf.length > 1_000_000) this.buf = ""; // defensive: never grow without bound
    return out;
  }
}

/** Opens one streaming GET; calls onChunk for each text chunk; resolves when the stream ends. */
export type StreamFetch = (url: string, headers: Readonly<Record<string, string>>, onChunk: (text: string) => void, signal: AbortSignal) => Promise<{ status: number }>;

export type TalasanjState = "NOT_CONFIGURED" | "CONNECTING" | "LIVE" | "RECONNECTING" | "STOPPED_TERMINAL" | "OFF";

export class TalasanjStream {
  private st: TalasanjState = "OFF";
  private ctrl: AbortController | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last: TalasanjSnapshot | null = null;
  private lastError: string | null = null;
  private readonly listeners: ((s: TalasanjSnapshot) => void)[] = [];
  /** Receive times of snapshots whose ounce changed (cadence measurement; memory only). */
  readonly ounceChangeTimes: number[] = [];

  constructor(
    private readonly key: () => string | null,
    private readonly deps: { open: StreamFetch; now?: () => number; url?: string; log?: (c: string, t: string) => void },
  ) {}

  onSnapshot(cb: (s: TalasanjSnapshot) => void): void {
    this.listeners.push(cb);
  }

  status(): { state: TalasanjState; last: TalasanjSnapshot | null; lastError: string | null; ounceChangeMedianMs: number | null } {
    const t = this.ounceChangeTimes;
    const gaps = t.slice(1).map((x, i) => x - (t[i] as number)).sort((a, b) => a - b);
    return { state: this.st, last: this.last, lastError: this.lastError, ounceChangeMedianMs: gaps.length ? (gaps[gaps.length >> 1] as number) : null };
  }

  start(): void {
    const k = this.key();
    if (!k || !k.trim()) {
      this.st = "NOT_CONFIGURED";
      return;
    }
    if (this.ctrl || this.timer || this.st === "STOPPED_TERMINAL") return; // single connection
    void this.run(k.trim());
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ctrl?.abort();
    this.ctrl = null;
    this.st = "OFF";
  }

  restart(): void {
    this.stop();
    this.attempt = 0;
    this.lastError = null;
    this.start();
  }

  /** Feeds one decoded payload (exposed for tests). */
  ingest(json: unknown): void {
    const s = parseTalasanjPrices(json, (this.deps.now ?? Date.now)());
    if (!s) return;
    if (s.ounceUsd !== null && s.ounceUsd !== this.last?.ounceUsd) {
      this.ounceChangeTimes.push(s.receivedAtUtcMs);
      if (this.ounceChangeTimes.length > 500) this.ounceChangeTimes.shift();
    }
    this.last = s;
    this.st = "LIVE";
    for (const l of this.listeners) l(s);
  }

  private async run(key: string): Promise<void> {
    const ctrl = new AbortController();
    this.ctrl = ctrl;
    this.st = this.attempt === 0 ? "CONNECTING" : "RECONNECTING";
    const sse = new SseParser();
    let status = 0;
    try {
      const r = await this.deps.open(
        this.deps.url ?? TALASANJ_STREAM_URL,
        { Authorization: `Bearer ${key}`, Accept: "text/event-stream", "X-Client-Name": "DaryaGold-Latency-Bot (personal extension)" },
        (text) => {
          for (const ev of sse.push(text)) {
            if (ev.event !== "prices") continue;
            try {
              this.ingest(JSON.parse(ev.data));
              this.attempt = 0;
            } catch {
              /* malformed event ignored */
            }
          }
        },
        ctrl.signal,
      );
      status = r.status;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message.slice(0, 120) : "stream error";
    }
    if (this.ctrl !== ctrl) return; // stopped
    this.ctrl = null;
    if (status === 401 || status === 403) {
      this.st = "STOPPED_TERMINAL";
      this.lastError = `HTTP ${status} (کلید نامعتبر یا شرط ذکر منبع)`;
      this.deps.log?.("TALASANJ_TERMINAL", this.lastError);
      return;
    }
    if (status) this.lastError = `stream ended (HTTP ${status})`;
    // 429 or any end: reconnect with capped exponential backoff (never a tight loop).
    const wait = Math.min(300_000, 5_000 * 2 ** this.attempt) * (status === 429 ? 4 : 1);
    this.attempt = Math.min(this.attempt + 1, 8);
    this.st = "RECONNECTING";
    this.timer = setTimeout(() => {
      this.timer = null;
      this.start();
    }, wait);
  }
}
