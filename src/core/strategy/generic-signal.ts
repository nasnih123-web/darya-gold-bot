/**
 * Dry-run signal for a GENERIC (owner-calibrated) site (1.2). Same formula as the DaryaGold signal (§7):
 *
 *   ExpectedNet = Gross − TotalCosts − Uncertainty      signal only if ExpectedNet > SafetyMargin
 *
 * in the SITE's own price units:
 *   Gross       = |β·ΔXAU_H − ΔSite_H|  (the part of the ounce move the site has not yet followed over the
 *                 last H = max(5 s, 2 × lag); β = calibrated plateau slope, site units per USD)
 *   TotalCosts  = owner-entered round-trip cost (+ displayed spread when read); no cost ⇒ no signal
 *   Uncertainty = out-of-sample RMSE of the lag model (site units)
 *   SafetyMargin= TotalCosts (an extra round trip; deliberately conservative, never lowered to make trades)
 * Requirements: lag confidence OK, β > 0, a LIVE quality-verified ounce feed. Output is DRY RUN ONLY —
 * a generic site has no click capability.
 */
import { asOfIndex, type SeriesPoint } from "../market-data/align";
import type { LagEstimate } from "../latency/lag";

export interface GenericDecision {
  readonly direction: "BUY" | "SELL" | null;
  readonly grossUnits: number | null;
  readonly costUnits: number | null;
  readonly uncertaintyUnits: number | null;
  readonly marginUnits: number | null;
  readonly expectedNetUnits: number | null;
  readonly horizonMs: number | null;
  readonly expiresAtUtcMs: number | null;
  readonly sitePrice: number | null;
  readonly rejectionsFa: readonly string[];
  readonly mode: "DRY_RUN_ONLY";
}

const valueKnownAt = (s: readonly SeriesPoint[], t: number): number | null => {
  const i = asOfIndex(s, t);
  return i >= 0 ? (s[i] as SeriesPoint).v : null;
};

export function genericSignal(
  xau: readonly SeriesPoint[],
  site: readonly SeriesPoint[],
  lag: LagEstimate,
  nowUtcMs: number,
  opts: { roundTripCost: number | null; spread: number | null; feedSignalsAllowed: boolean },
): GenericDecision {
  const rej: string[] = [];
  const beta = lag.eventStudy.plateauBeta;
  if (lag.confidence !== "OK") rej.push(`تأخیر هنوز معتبر نیست (${lag.confidence}).`);
  if (beta === null || !(beta > 0)) rej.push("ضریب واکنش سایت به اونس (β) کالیبره نشده یا مثبت نیست.");
  if (opts.roundTripCost === null || !(opts.roundTripCost >= 0)) rej.push("هزینهٔ رفت‌وبرگشت این سایت را مالک وارد نکرده است؛ بدون هزینه سیگنالی ساخته نمی‌شود.");
  if (!opts.feedSignalsAllowed) rej.push("منبع اونس زنده و با کیفیت اندازه‌گیری‌شده نیست.");
  const sitePrice = site.length ? (site[site.length - 1] as SeriesPoint).v : null;
  const H = lag.lagMs === null ? null : Math.max(5_000, 2 * lag.lagMs);
  let gross: number | null = null;
  let signed: number | null = null;
  if (beta !== null && H !== null) {
    const x1 = valueKnownAt(xau, nowUtcMs);
    const x0 = valueKnownAt(xau, nowUtcMs - H);
    const s1 = valueKnownAt(site, nowUtcMs);
    const s0 = valueKnownAt(site, nowUtcMs - H);
    if (x1 !== null && x0 !== null && s1 !== null && s0 !== null) {
      signed = beta * (x1 - x0) - (s1 - s0);
      gross = Math.abs(signed);
    } else rej.push("دادهٔ کافی در افق سیگنال نیست.");
  }
  const cost = opts.roundTripCost === null ? null : opts.roundTripCost + (opts.spread !== null && opts.spread > 0 ? opts.spread : 0);
  const unc = lag.oos.rmseLines;
  if (unc === null) rej.push("خطای پیش‌بینی خارج از نمونه در دسترس نیست.");
  const margin = cost;
  const net = gross !== null && cost !== null && unc !== null ? gross - cost - unc : null;
  if (net !== null && margin !== null && !(net > margin)) rej.push("سود خالص مورد انتظار از حاشیهٔ اطمینان بیشتر نیست.");
  const ok = rej.length === 0 && signed !== null && signed !== 0;
  return {
    direction: ok ? (signed as number) > 0 ? "BUY" : "SELL" : null,
    grossUnits: gross,
    costUnits: cost,
    uncertaintyUnits: unc,
    marginUnits: margin,
    expectedNetUnits: net,
    horizonMs: H,
    expiresAtUtcMs: ok && lag.lagMs !== null ? nowUtcMs + lag.lagMs : null,
    sitePrice,
    rejectionsFa: rej,
    mode: "DRY_RUN_ONLY",
  };
}
