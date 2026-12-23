import type { Freshness, OunceQuote } from "./types";

/**
 * Ounce source: gold-api.com free endpoint used by the legacy extension
 * (legacy/content.js line 154). Observed payload (2026-12-23):
 *   {"currency":"USD","price":3607.02002,"symbol":"XAU","updatedAt":"2026-12-23T00:02:37Z", ...}
 * Update cadence is roughly 30 s (not tick-by-tick). This limit is reported, not hidden.
 */
export const GOLD_API_SOURCE = {
  id: "gold-api.com/XAU",
  name: "gold-api.com (free, ~30s)",
  url: "https://api.gold-api.com/price/XAU",
} as const;

export interface OunceSourceConfig {
  /** Age (publication → now) below which the quote is FRESH. */
  readonly freshMs: number;
  /** Age above which the quote is STALE (no new signal may be produced). */
  readonly staleMs: number;
  /** Tolerated clock skew for a publication time in the future. */
  readonly futureToleranceMs: number;
  /** Minimum interval between network requests (rate limit / cache). */
  readonly minRequestIntervalMs: number;
  /** Backoff after an error: base and cap. */
  readonly errorBackoffBaseMs: number;
  readonly errorBackoffMaxMs: number;
}

export const DEFAULT_OUNCE_CONFIG: OunceSourceConfig = {
  freshMs: 45_000,
  staleMs: 90_000,
  futureToleranceMs: 5_000,
  minRequestIntervalMs: 15_000,
  errorBackoffBaseMs: 30_000,
  errorBackoffMaxMs: 10 * 60_000,
};

export type OunceParseResult =
  | { readonly ok: true; readonly quote: OunceQuote }
  | { readonly ok: false; readonly reason: string };

/** Strict ISO-8601 UTC/offset timestamp parser. Anything else is rejected (no guessing). */
export function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
  if (!iso.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function parseGoldApiPayload(payload: unknown, receivedAtUtcMs: number): OunceParseResult {
  if (typeof payload !== "object" || payload === null) return { ok: false, reason: "payload is not an object" };
  const p = payload as Record<string, unknown>;
  if (p["symbol"] !== undefined && p["symbol"] !== "XAU") return { ok: false, reason: "unexpected symbol" };
  if (p["currency"] !== undefined && p["currency"] !== "USD") return { ok: false, reason: "unexpected currency" };
  const price = typeof p["price"] === "number" ? p["price"] : Number.NaN;
  if (!Number.isFinite(price) || price <= 0) return { ok: false, reason: "invalid price" };
  // Sanity band for XAU/USD; outside it the payload is treated as corrupt rather than traded on.
  if (price < 500 || price > 20_000) return { ok: false, reason: "price outside sanity band" };
  const updatedAtUtcMs = parseIsoTimestamp(p["updatedAt"]);
  return {
    ok: true,
    quote: {
      sourceId: GOLD_API_SOURCE.id,
      sourceName: GOLD_API_SOURCE.name,
      price,
      kind: "DISPLAYED_INDICATIVE",
      bid: null,
      ask: null,
      updatedAtUtcMs,
      receivedAtUtcMs,
    },
  };
}

/** Freshness from the provider's publication time — never from the receive time. */
export function classifyFreshness(
  quote: Pick<OunceQuote, "updatedAtUtcMs"> | null,
  nowUtcMs: number,
  cfg: OunceSourceConfig = DEFAULT_OUNCE_CONFIG,
): Freshness {
  if (!quote || quote.updatedAtUtcMs === null) return "UNKNOWN";
  const age = nowUtcMs - quote.updatedAtUtcMs;
  if (age < -cfg.futureToleranceMs) return "FUTURE";
  if (age <= cfg.freshMs) return "FRESH";
  if (age <= cfg.staleMs) return "AGING";
  return "STALE";
}

/** A quote is a new observation only if its publication time or price changed. */
export function isNewObservation(prev: OunceQuote | null, next: OunceQuote): boolean {
  if (!prev) return true;
  if (next.updatedAtUtcMs === null) return false; // cannot prove it is new
  return next.updatedAtUtcMs !== prev.updatedAtUtcMs || next.price !== prev.price;
}

/** Persisted fetcher state (survives service-worker restarts via the injected store). */
export interface OunceFetchState {
  readonly lastQuote: OunceQuote | null;
  readonly lastRequestAtUtcMs: number | null;
  readonly consecutiveErrors: number;
  readonly backoffUntilUtcMs: number | null;
  readonly lastError: string | null;
}

export const EMPTY_OUNCE_STATE: OunceFetchState = {
  lastQuote: null,
  lastRequestAtUtcMs: null,
  consecutiveErrors: 0,
  backoffUntilUtcMs: null,
  lastError: null,
};

export interface OunceStateStore {
  load(): Promise<OunceFetchState>;
  save(state: OunceFetchState): Promise<void>;
}

export type FetchJson = (url: string) => Promise<{ status: number; json: unknown }>;

export interface OunceSnapshot {
  readonly quote: OunceQuote | null;
  readonly freshness: Freshness;
  readonly fromCache: boolean;
  readonly newObservation: boolean;
  readonly lastError: string | null;
  readonly backoffUntilUtcMs: number | null;
}

/**
 * Cached, rate-limited, restart-safe fetcher. Concurrent callers share one in-flight request.
 */
export class OunceFetcher {
  private inFlight: Promise<OunceSnapshot> | null = null;

  constructor(
    private readonly fetchJson: FetchJson,
    private readonly store: OunceStateStore,
    private readonly now: () => number = Date.now,
    private readonly cfg: OunceSourceConfig = DEFAULT_OUNCE_CONFIG,
  ) {}

  get(): Promise<OunceSnapshot> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.run().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private snapshot(state: OunceFetchState, fromCache: boolean, newObservation: boolean): OunceSnapshot {
    return {
      quote: state.lastQuote,
      freshness: classifyFreshness(state.lastQuote, this.now(), this.cfg),
      fromCache,
      newObservation,
      lastError: state.lastError,
      backoffUntilUtcMs: state.backoffUntilUtcMs,
    };
  }

  private async run(): Promise<OunceSnapshot> {
    const state = await this.store.load();
    const t = this.now();
    if (state.backoffUntilUtcMs !== null && t < state.backoffUntilUtcMs) return this.snapshot(state, true, false);
    if (state.lastRequestAtUtcMs !== null && t - state.lastRequestAtUtcMs < this.cfg.minRequestIntervalMs) {
      return this.snapshot(state, true, false);
    }
    // Record the request time before the network call so a crash mid-request still rate-limits.
    let next: OunceFetchState = { ...state, lastRequestAtUtcMs: t };
    await this.store.save(next);
    try {
      const res = await this.fetchJson(GOLD_API_SOURCE.url);
      if (res.status === 429) throw new Error("rate limited (HTTP 429)");
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
      const parsed = parseGoldApiPayload(res.json, this.now());
      if (!parsed.ok) throw new Error(parsed.reason);
      const isNew = isNewObservation(state.lastQuote, parsed.quote);
      next = {
        ...next,
        lastQuote: isNew ? parsed.quote : (state.lastQuote ?? parsed.quote),
        consecutiveErrors: 0,
        backoffUntilUtcMs: null,
        lastError: parsed.quote.updatedAtUtcMs === null ? "updatedAt missing or not ISO-8601" : null,
      };
      await this.store.save(next);
      return this.snapshot(next, false, isNew);
    } catch (e) {
      const errors = state.consecutiveErrors + 1;
      const backoff = Math.min(this.cfg.errorBackoffMaxMs, this.cfg.errorBackoffBaseMs * 2 ** (errors - 1));
      next = {
        ...next,
        consecutiveErrors: errors,
        backoffUntilUtcMs: this.now() + backoff,
        lastError: e instanceof Error ? e.message : String(e),
      };
      await this.store.save(next);
      return this.snapshot(next, true, false);
    }
  }
}
