/**
 * Cross-source comparison (spec §3.6 "اختلاف قیمت با منبع دوم"). Pure.
 * Two events are comparable only when their provider times are close (|Δpublish| ≤ maxSkewMs) and both
 * have a publish time; otherwise the comparison says so instead of comparing apples to oranges.
 */
import type { PriceEvent } from "./provider-interface";
import { dist, type Dist } from "./source-health";

export interface Comparison {
  readonly comparable: boolean;
  readonly reason: "OK" | "MISSING_TIMESTAMP" | "TIME_SKEW";
  readonly divergenceUsd: number | null;
  readonly divergenceBps: number | null;
  readonly publishSkewMs: number | null;
  readonly divergent: boolean;
}

export function compareEvents(a: PriceEvent, b: PriceEvent, maxSkewMs = 2000, maxBps = 10): Comparison {
  if (a.publishedAtUtcMs === null || b.publishedAtUtcMs === null) return { comparable: false, reason: "MISSING_TIMESTAMP", divergenceUsd: null, divergenceBps: null, publishSkewMs: null, divergent: false };
  const skew = a.publishedAtUtcMs - b.publishedAtUtcMs;
  if (Math.abs(skew) > maxSkewMs) return { comparable: false, reason: "TIME_SKEW", divergenceUsd: null, divergenceBps: null, publishSkewMs: skew, divergent: false };
  const d = a.price - b.price;
  const bps = (d / ((a.price + b.price) / 2)) * 10_000;
  return { comparable: true, reason: "OK", divergenceUsd: d, divergenceBps: bps, publishSkewMs: skew, divergent: Math.abs(bps) > maxBps };
}

/** Rolling comparison statistics between a primary and a secondary source. */
export class SourceComparator {
  private readonly bps: number[] = [];
  private compared = 0;
  private skipped = 0;
  private divergentCount = 0;
  constructor(private readonly maxSkewMs = 2000, private readonly maxBps = 10) {}
  add(a: PriceEvent, b: PriceEvent): Comparison {
    const c = compareEvents(a, b, this.maxSkewMs, this.maxBps);
    if (!c.comparable) this.skipped++;
    else {
      this.compared++;
      this.bps.push(c.divergenceBps as number);
      if (this.bps.length > 2000) this.bps.shift();
      if (c.divergent) this.divergentCount++;
    }
    return c;
  }
  summary(): { compared: number; skipped: number; divergentPct: number | null; absBps: Dist | null } {
    return { compared: this.compared, skipped: this.skipped, divergentPct: this.compared ? Math.round((1000 * this.divergentCount) / this.compared) / 10 : null, absBps: dist(this.bps.map(Math.abs)) };
  }
}
