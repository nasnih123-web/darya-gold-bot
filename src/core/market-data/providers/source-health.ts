/**
 * Event validation and source health / speed statistics (spec §3.5, §3.6). Pure.
 *
 * EventValidator flags each raw quote: duplicate, out-of-order, future timestamp, wall-clock jump,
 * stale (receive − publish beyond a limit, or the provider's own stale flag), missing timestamps.
 * SourceHealth keeps rolling, MEASURED statistics; a source is operational only when those
 * statistics meet the minimum quality thresholds (never on a vendor's "live" claim).
 */
import type { EventFlag, RawQuote, SourceQuality } from "./provider-interface";

export interface ValidatorConfig {
  /** Publish time more than this ahead of the receive time ⇒ FUTURE_TIMESTAMP (clock skew tolerance). */
  readonly futureToleranceMs: number;
  /** receive − publish above this ⇒ STALE. */
  readonly staleMs: number;
  /** |Δwall − Δmonotonic| between two messages above this ⇒ CLOCK_JUMP. */
  readonly clockJumpMs: number;
}

export const DEFAULT_VALIDATOR: ValidatorConfig = { futureToleranceMs: 2000, staleMs: 5000, clockJumpMs: 2000 };

export interface Validated {
  readonly flags: readonly EventFlag[];
  /** false ⇒ do not use as a new price observation (duplicate / out-of-order / future). */
  readonly accept: boolean;
  readonly isStale: boolean;
}

export class EventValidator {
  private lastPub: number | null = null;
  private lastPrice: number | null = null;
  private lastWall: number | null = null;
  private lastMono: number | null = null;

  constructor(private readonly cfg: ValidatorConfig = DEFAULT_VALIDATOR) {}

  reset(): void {
    this.lastWall = null;
    this.lastMono = null;
  }

  check(q: RawQuote, receivedAtUtcMs: number, receivedMonotonicMs: number): Validated {
    const f: EventFlag[] = [];
    if (q.snapshot) f.push("SNAPSHOT");
    if (q.sourceTimestampUtcMs === null) f.push("SOURCE_TIMESTAMP_MISSING");
    if (q.publishedAtUtcMs === null) f.push("PUBLISH_TIMESTAMP_MISSING");
    if (this.lastWall !== null && this.lastMono !== null) {
      const dw = receivedAtUtcMs - this.lastWall;
      const dm = receivedMonotonicMs - this.lastMono;
      if (Math.abs(dw - dm) > this.cfg.clockJumpMs) f.push("CLOCK_JUMP");
    }
    this.lastWall = receivedAtUtcMs;
    this.lastMono = receivedMonotonicMs;
    let reject = false;
    const pub = q.publishedAtUtcMs;
    if (pub !== null) {
      if (pub - receivedAtUtcMs > this.cfg.futureToleranceMs) {
        f.push("FUTURE_TIMESTAMP");
        reject = true;
      }
      if (this.lastPub !== null && pub < this.lastPub) {
        f.push("OUT_OF_ORDER");
        reject = true;
      } else if (this.lastPub !== null && pub === this.lastPub && q.price === this.lastPrice) {
        f.push("DUPLICATE");
        reject = true;
      }
    } else if (this.lastPrice !== null && q.price === this.lastPrice) {
      f.push("DUPLICATE");
      reject = true;
    }
    let stale = q.providerStale;
    if (q.providerStale) f.push("PROVIDER_STALE_FLAG");
    if (pub !== null && receivedAtUtcMs - pub > this.cfg.staleMs) stale = true;
    if (stale) f.push("STALE");
    if (!reject) {
      if (pub !== null) this.lastPub = pub;
      this.lastPrice = q.price;
    }
    return { flags: f, accept: !reject, isStale: stale };
  }
}

export interface Dist {
  readonly n: number;
  readonly mean: number;
  readonly median: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

export function dist(values: readonly number[]): Dist | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const q = (p: number) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(p * v.length) - 1))] as number;
  return { n: v.length, mean: v.reduce((s, x) => s + x, 0) / v.length, median: q(0.5), p95: q(0.95), p99: q(0.99), max: v[v.length - 1] as number };
}

export interface QualityThresholds {
  /** Minimum distinct price changes measured before any verdict. */
  readonly minDistinctChanges: number;
  /** Median interval between distinct published prices must be ≤ this (ms). Target ≤ 1 s, acceptable ≤ 5 s. */
  readonly maxMedianPublishIntervalMs: number;
  /** p95 receive − publish delay must be ≤ this (ms). */
  readonly maxP95ReceiveDelayMs: number;
  readonly maxMissingPublishTsPct: number;
  readonly maxStalePct: number;
  readonly minConnectedPct: number;
}

export const DEFAULT_QUALITY: QualityThresholds = {
  minDistinctChanges: 30,
  maxMedianPublishIntervalMs: 5000,
  maxP95ReceiveDelayMs: 3000,
  maxMissingPublishTsPct: 0,
  maxStalePct: 5,
  minConnectedPct: 95,
};

export interface HealthSummary {
  readonly events: number;
  readonly distinctChanges: number;
  readonly duplicatePct: number | null;
  readonly missingPublishTsPct: number | null;
  readonly missingSourceTsPct: number | null;
  readonly stalePct: number | null;
  readonly connectedPct: number | null;
  readonly publishIntervalMs: Dist | null;
  readonly receiveIntervalMs: Dist | null;
  readonly receiveMinusPublishMs: Dist | null;
  readonly lastMessageAtUtcMs: number | null;
}

const MAX_SAMPLES = 2000;
const push = (a: number[], v: number) => {
  a.push(v);
  if (a.length > MAX_SAMPLES) a.shift();
};
const pct = (x: number, n: number) => (n > 0 ? Math.round((1000 * x) / n) / 10 : null);

/** Rolling measured statistics for one source (memory only; recomputed after a restart). */
export class SourceHealth {
  private events = 0;
  private dup = 0;
  private missPub = 0;
  private missSrc = 0;
  private stale = 0;
  private changes = 0;
  private lastPrice: number | null = null;
  private lastChangePub: number | null = null;
  private lastChangeMono: number | null = null;
  private readonly pubIntervals: number[] = [];
  private readonly recvIntervals: number[] = [];
  private readonly delays: number[] = [];
  private lastMessageAt: number | null = null;
  private connectedSince: number | null = null;
  private connectedMs = 0;
  private observedSince: number | null = null;

  constructor(private readonly thresholds: QualityThresholds = DEFAULT_QUALITY) {}

  /** Any frame (tick, heartbeat, state) — liveness only. */
  message(nowUtcMs: number): void {
    this.lastMessageAt = nowUtcMs;
  }

  connected(nowMono: number): void {
    if (this.observedSince === null) this.observedSince = nowMono;
    if (this.connectedSince === null) this.connectedSince = nowMono;
  }

  disconnected(nowMono: number): void {
    if (this.observedSince === null) this.observedSince = nowMono;
    if (this.connectedSince !== null) this.connectedMs += nowMono - this.connectedSince;
    this.connectedSince = null;
  }

  /** One validated quote (snapshots are not counted for cadence statistics). */
  record(q: RawQuote, v: { flags: readonly string[]; isStale: boolean }, receivedAtUtcMs: number, receivedMono: number): void {
    if (q.snapshot) return;
    this.events++;
    if (v.flags.includes("DUPLICATE")) this.dup++;
    if (q.publishedAtUtcMs === null) this.missPub++;
    if (q.sourceTimestampUtcMs === null) this.missSrc++;
    if (v.isStale) this.stale++;
    if (q.publishedAtUtcMs !== null) push(this.delays, receivedAtUtcMs - q.publishedAtUtcMs);
    if (v.flags.includes("DUPLICATE") || v.flags.includes("OUT_OF_ORDER") || v.flags.includes("FUTURE_TIMESTAMP")) return;
    if (this.lastPrice !== null && q.price !== this.lastPrice) {
      this.changes++;
      if (q.publishedAtUtcMs !== null && this.lastChangePub !== null) push(this.pubIntervals, q.publishedAtUtcMs - this.lastChangePub);
      if (this.lastChangeMono !== null) push(this.recvIntervals, receivedMono - this.lastChangeMono);
    }
    if (this.lastPrice === null || q.price !== this.lastPrice) {
      this.lastPrice = q.price;
      this.lastChangePub = q.publishedAtUtcMs;
      this.lastChangeMono = receivedMono;
    }
  }

  summary(nowMono: number): HealthSummary {
    const observed = this.observedSince === null ? 0 : nowMono - this.observedSince;
    const conn = this.connectedMs + (this.connectedSince !== null ? nowMono - this.connectedSince : 0);
    return {
      events: this.events,
      distinctChanges: this.changes,
      duplicatePct: pct(this.dup, this.events),
      missingPublishTsPct: pct(this.missPub, this.events),
      missingSourceTsPct: pct(this.missSrc, this.events),
      stalePct: pct(this.stale, this.events - this.missPub),
      connectedPct: observed > 0 ? Math.round((1000 * conn) / observed) / 10 : null,
      publishIntervalMs: dist(this.pubIntervals),
      receiveIntervalMs: dist(this.recvIntervals),
      receiveMinusPublishMs: dist(this.delays),
      lastMessageAtUtcMs: this.lastMessageAt,
    };
  }

  /** Verdict on MEASURED data only. UNVERIFIED until enough distinct changes were seen. */
  quality(nowMono: number): { quality: SourceQuality; reasonsFa: string[] } {
    const s = this.summary(nowMono);
    const t = this.thresholds;
    if (s.distinctChanges < t.minDistinctChanges) return { quality: "UNVERIFIED", reasonsFa: [`تعداد تغییر قیمت اندازه‌گیری‌شده (${s.distinctChanges}) کمتر از حداقل ${t.minDistinctChanges} است`] };
    const r: string[] = [];
    if (!s.publishIntervalMs || s.publishIntervalMs.median > t.maxMedianPublishIntervalMs) r.push(`میانهٔ فاصلهٔ انتشار قیمت‌های متفاوت ${s.publishIntervalMs ? Math.round(s.publishIntervalMs.median) : "نامشخص"} ms > ${t.maxMedianPublishIntervalMs}`);
    if (!s.receiveMinusPublishMs || s.receiveMinusPublishMs.p95 > t.maxP95ReceiveDelayMs) r.push(`صدک ۹۵ تأخیر انتشار تا دریافت ${s.receiveMinusPublishMs ? Math.round(s.receiveMinusPublishMs.p95) : "نامشخص"} ms > ${t.maxP95ReceiveDelayMs}`);
    if ((s.missingPublishTsPct ?? 100) > t.maxMissingPublishTsPct) r.push(`${s.missingPublishTsPct}% پیام‌ها زمان انتشار ندارند`);
    if ((s.stalePct ?? 100) > t.maxStalePct) r.push(`${s.stalePct}% داده‌ها کهنه‌اند`);
    if ((s.connectedPct ?? 0) < t.minConnectedPct) r.push(`اتصال سالم فقط ${s.connectedPct ?? 0}% زمان`);
    return r.length ? { quality: "DEGRADED", reasonsFa: r } : { quality: "OK", reasonsFa: [] };
  }
}
