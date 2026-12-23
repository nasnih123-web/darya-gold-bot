/**
 * Time alignment of XAU and FX at the decision instant (spec §4.3). Pure.
 *
 *  - FX "as of" the decision time: the newest rate PUBLISHED and RECEIVED at or before the decision
 *    (no look-ahead), from the ONE series the model uses (same type/side/unit/source);
 *  - an old FX rate is never used to correct a new XAU price: if the FX publication is older than
 *    `maxFxAgeMs` at the decision time, or further than `maxSkewMs` from the XAU publication, the
 *    alignment is INVALID (the fair value is then not computed with FX);
 *  - the anchor FX (at the time the current Darya price absorbed XAU) is looked up the same way;
 *  - a valid but loosely aligned pair is reported with an uncertainty factor (≥ 1) the model applies.
 */
import { sameSeries, type FxRate } from "./fx-rate";

export interface AlignConfig {
  readonly maxFxAgeMs: number;
  readonly maxSkewMs: number;
  /** Skew at which the uncertainty factor reaches 2 (linear from 1 at 0 skew). */
  readonly skewForDoubleUncertaintyMs: number;
}

export const DEFAULT_ALIGN: AlignConfig = { maxFxAgeMs: 5 * 60_000, maxSkewMs: 5 * 60_000, skewForDoubleUncertaintyMs: 2 * 60_000 };

export type AlignFailure = "NO_FX" | "FX_STALE_AT_DECISION" | "FX_XAU_SKEW" | "NO_FX_AT_ANCHOR" | "MIXED_SERIES" | "MISSING_TIMESTAMP";

export const ALIGN_FA: Readonly<Record<AlignFailure, string>> = {
  NO_FX: "هیچ نرخ ارزی تا زمان تصمیم منتشر/دریافت نشده است",
  FX_STALE_AT_DECISION: "نرخ ارز در زمان تصمیم کهنه است",
  FX_XAU_SKEW: "فاصلهٔ زمانی نرخ ارز و اونس بیش از حد مجاز است",
  NO_FX_AT_ANCHOR: "نرخ ارز در زمان لنگر (واکنش قبلی مظنه) موجود نیست",
  MIXED_SERIES: "نرخ‌های ارز از انواع/منابع متفاوت‌اند و قابل ترکیب نیستند",
  MISSING_TIMESTAMP: "نرخ ارز زمان انتشار ندارد",
};

export type Alignment =
  | { readonly ok: true; readonly fxNow: FxRate; readonly fxAnchor: FxRate; readonly fxAgeMs: number; readonly skewMs: number; readonly uncertaintyFactor: number }
  | { readonly ok: false; readonly reason: AlignFailure; readonly reasonFa: string };

const fail = (reason: AlignFailure): Alignment => ({ ok: false, reason, reasonFa: ALIGN_FA[reason] });

/** Newest rate published AND received at or before t. */
export function fxAsOf(series: readonly FxRate[], t: number): FxRate | null {
  let best: FxRate | null = null;
  for (const r of series) {
    if (r.publishedAtUtcMs === null || r.publishedAtUtcMs > t || r.receivedAtUtcMs > t) continue;
    if (!best || (r.publishedAtUtcMs as number) > (best.publishedAtUtcMs as number)) best = r;
  }
  return best;
}

export function alignFx(i: { series: readonly FxRate[]; decisionUtcMs: number; xauPublishedAtUtcMs: number; anchorUtcMs: number }, cfg: AlignConfig = DEFAULT_ALIGN): Alignment {
  if (!i.series.length) return fail("NO_FX");
  const first = i.series[0] as FxRate;
  if (i.series.some((r) => !sameSeries(r, first))) return fail("MIXED_SERIES");
  if (i.series.every((r) => r.publishedAtUtcMs === null)) return fail("MISSING_TIMESTAMP");
  const now = fxAsOf(i.series, i.decisionUtcMs);
  if (!now) return fail("NO_FX");
  const age = i.decisionUtcMs - (now.publishedAtUtcMs as number);
  if (age > cfg.maxFxAgeMs) return fail("FX_STALE_AT_DECISION");
  const skew = Math.abs(i.xauPublishedAtUtcMs - (now.publishedAtUtcMs as number));
  if (skew > cfg.maxSkewMs) return fail("FX_XAU_SKEW");
  const anchor = fxAsOf(i.series, i.anchorUtcMs);
  if (!anchor) return fail("NO_FX_AT_ANCHOR");
  return { ok: true, fxNow: now, fxAnchor: anchor, fxAgeMs: age, skewMs: skew, uncertaintyFactor: 1 + skew / cfg.skewForDoubleUncertaintyMs };
}
