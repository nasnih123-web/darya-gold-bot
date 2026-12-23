/**
 * Multi-source real-time market data (1.1 remediation spec §3.4–§3.6). Pure types + small helpers.
 *
 * Three times are kept apart for every price event and are NEVER substituted for one another:
 *  - sourceTimestampUtcMs: when the upstream venue / source stamped the price (null if not provided);
 *  - publishedAtUtcMs:     when the provider says it computed / published the price (null if not provided);
 *  - receivedAtUtcMs:      when this extension received the message (wall clock) — never used as either
 *                          of the two above; a missing provider time is flagged, not filled in.
 * receivedMonotonicMs (performance.now) is used for intervals, so a wall-clock jump cannot fake a delay.
 */
import type { HealthSummary } from "./source-health";

export type ConnectionState =
  | "NOT_CONFIGURED" // no API key entered by the owner
  | "CONNECTING"
  | "AUTHENTICATING"
  | "LIVE" // subscribed and receiving
  | "MARKET_CLOSED" // provider says the market is closed (no "live" label)
  | "RECONNECTING"
  | "DISCONNECTED"
  | "STOPPED_TERMINAL"; // auth / plan / quota error: never retried automatically

export type SourceQuality =
  | "UNVERIFIED" // not enough measured evidence yet (never operational)
  | "OK" // meets the minimum quality thresholds on measured data
  | "DEGRADED" // measured but below thresholds
  | "STALE" // no fresh data
  | "DOWN"; // not connected

export type EventFlag =
  | "SOURCE_TIMESTAMP_MISSING"
  | "PUBLISH_TIMESTAMP_MISSING"
  | "DUPLICATE"
  | "OUT_OF_ORDER"
  | "FUTURE_TIMESTAMP"
  | "CLOCK_JUMP"
  | "STALE"
  | "PROVIDER_STALE_FLAG"
  | "SNAPSHOT";

export interface PriceEvent {
  readonly sourceId: string;
  readonly symbol: string;
  readonly price: number;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly sourceTimestampUtcMs: number | null;
  readonly publishedAtUtcMs: number | null;
  readonly receivedAtUtcMs: number;
  readonly receivedMonotonicMs: number;
  /** Per-provider increasing counter of accepted events. */
  readonly sequence: number;
  readonly isStale: boolean;
  readonly connectionState: ConnectionState;
  readonly sourceQuality: SourceQuality;
  readonly flags: readonly EventFlag[];
}

/** Raw parsed quote before validation (what a protocol parser extracts from one frame). */
export interface RawQuote {
  readonly symbol: string;
  readonly price: number;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly sourceTimestampUtcMs: number | null;
  readonly publishedAtUtcMs: number | null;
  readonly providerStale: boolean;
  readonly snapshot: boolean;
}

/** Minimal WebSocket surface (browser WebSocket and the `ws` package both fit). */
export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type WsFactory = (url: string) => WsLike;

export interface ProviderClock {
  now(): number;
  mono(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}

export const realClock: ProviderClock = {
  now: () => Date.now(),
  mono: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** One HTTP GET for a reconnect SNAPSHOT only (never a polling loop). Headers carry the key; never the URL. */
export type SnapshotFetch = (url: string, headers: Readonly<Record<string, string>>) => Promise<{ status: number; json: unknown }>;

export interface ProviderStatus {
  readonly sourceId: string;
  readonly displayName: string;
  readonly symbol: string;
  readonly state: ConnectionState;
  readonly quality: SourceQuality;
  readonly lastEvent: PriceEvent | null;
  readonly lastMessageAtUtcMs: number | null;
  readonly lastError: string | null;
  readonly reconnects: number;
  readonly qualityReasonsFa: readonly string[];
  /** Measured statistics (memory only; restart ⇒ starts again). */
  readonly health: HealthSummary | null;
}

export interface MarketDataProvider {
  readonly sourceId: string;
  readonly displayName: string;
  readonly symbol: string;
  /** Opens the single connection (no-op when one is open or opening). */
  start(): void;
  /** Closes the connection and stops reconnecting. */
  stop(): void;
  status(): ProviderStatus;
  onEvent(cb: (e: PriceEvent) => void): void;
}

export function parseDecimal(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string" || !/^-?\d+(\.\d+)?$/.test(v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Strict ISO-8601 with Z or offset (fractional seconds allowed); anything else ⇒ null (no guessing). */
export function parseIsoUtc(v: unknown): number | null {
  if (typeof v !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const ms = Date.parse(v.replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(ms) ? ms : null;
}
