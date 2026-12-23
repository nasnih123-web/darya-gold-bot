/**
 * Fair-value model (spec §5.5, §6). Pure.
 *
 *   FairValue(t) = f(XAU(t), FX(t), MarketState(t))
 *   Residual(t)  = FairValue(t) − DaryaMid(t)
 *
 * Two explicit variants, never mixed silently:
 *  - RATIO_WITH_FX: mazaneh ∝ XAU × USD/IRR, so FairValue = Darya_anchor × (XAU·FX)/(XAU_anchor·FX_anchor).
 *    Requires FX at both times from a documented, time-stamped source.
 *  - LINEAR_BETA_NO_FX: FairValue = Darya_anchor + β·(XAU − XAU_anchor), β in lines per USD,
 *    estimated from data (event study). FX is NOT an input: this assumes FX is constant over the
 *    horizon. The result always carries `fxMissing: true` and a Persian warning so the system can
 *    never present an FX-driven move as an opportunity without saying so.
 *
 * Anchor: the XAU level already "absorbed" by the current Darya price = XAU as known at
 * (time of the last Darya change − estimated lag). Only data known at decision time is used.
 *
 * β and the capture coefficient: initial 20 lines/$ and 50 % are PRIORS (flagged PRIOR_ONLY);
 * calibrated values replace them only with enough out-of-sample evidence; the capture coefficient
 * may increase by at most `maxCaptureStep` per calibration (never aggressively after a few wins).
 */
import { asOfIndex, type SeriesPoint } from "../market-data/align";

export interface FxQuote {
  readonly rate: number; // toman per USD
  readonly publishedAtUtcMs: number;
  readonly sourceId: string;
}

export interface FairValueParams {
  readonly betaLinesPerUsd: number;
  readonly betaSource: "PRIOR" | "CALIBRATED";
  readonly captureCoefficient: number;
  readonly captureSource: "PRIOR" | "CALIBRATED";
  readonly lagMs: number;
  /** RMSE (lines) of out-of-sample predictions; null → uncertainty unknown (entry must be refused). */
  readonly predictionRmseLines: number | null;
}

export const PRIOR_PARAMS: FairValueParams = {
  betaLinesPerUsd: 20,
  betaSource: "PRIOR",
  captureCoefficient: 0.5,
  captureSource: "PRIOR",
  lagMs: 0,
  predictionRmseLines: null,
};

export interface FairValueInput {
  readonly nowUtcMs: number;
  readonly xau: readonly SeriesPoint[];
  readonly darya: readonly SeriesPoint[];
  readonly fxNow?: FxQuote | null;
  readonly fxAnchor?: FxQuote | null;
  readonly params: FairValueParams;
}

export interface FairValueResult {
  readonly variant: "RATIO_WITH_FX" | "LINEAR_BETA_NO_FX";
  readonly fxMissing: boolean;
  readonly priorOnly: boolean;
  readonly xauNow: number;
  readonly xauNowPublishedAt: number;
  readonly xauAnchor: number;
  readonly daryaNow: number;
  readonly daryaChangedAt: number;
  readonly fairValue: number;
  readonly residualLines: number; // Fair − Darya
  readonly xauMoveSinceAnchor: number;
  readonly expectedRemainingLines: number; // residual × capture
  readonly uncertaintyLines: number | null;
  readonly warningsFa: readonly string[];
}

export type FairValueOutcome = { ok: true; value: FairValueResult } | { ok: false; reason: "NO_XAU" | "NO_DARYA" | "NO_ANCHOR" | "INVALID_PARAMS" | "FX_STALE_OR_INVALID" };

export function computeFairValue(i: FairValueInput): FairValueOutcome {
  const p = i.params;
  if (!(p.betaLinesPerUsd > 0) || !(p.captureCoefficient >= 0 && p.captureCoefficient <= 1) || !(p.lagMs >= 0)) return { ok: false, reason: "INVALID_PARAMS" };
  const xi = asOfIndex(i.xau, i.nowUtcMs);
  if (xi < 0) return { ok: false, reason: "NO_XAU" };
  const di = asOfIndex(i.darya, i.nowUtcMs);
  if (di < 0) return { ok: false, reason: "NO_DARYA" };
  const x = i.xau[xi] as SeriesPoint;
  const d = i.darya[di] as SeriesPoint;
  // XAU absorbed by the current Darya price: as known at (Darya change time − lag).
  const ai = asOfIndex(i.xau, d.t - p.lagMs);
  if (ai < 0) return { ok: false, reason: "NO_ANCHOR" };
  const xa = (i.xau[ai] as SeriesPoint).v;
  const warnings: string[] = [];
  const priorOnly = p.betaSource === "PRIOR" || p.captureSource === "PRIOR";
  if (priorOnly) warnings.push("پارامترهای مدل فرض اولیه‌اند (۲۰ خط به‌ازای هر دلار، ضریب ۵۰٪) و با دادهٔ واقعی کالیبره نشده‌اند.");
  let variant: FairValueResult["variant"];
  let fair: number;
  const fxOk = (q: FxQuote | null | undefined): q is FxQuote => !!q && Number.isFinite(q.rate) && q.rate > 0 && q.publishedAtUtcMs <= i.nowUtcMs;
  if (i.fxNow !== undefined && i.fxNow !== null) {
    if (!fxOk(i.fxNow) || !fxOk(i.fxAnchor)) return { ok: false, reason: "FX_STALE_OR_INVALID" };
    variant = "RATIO_WITH_FX";
    fair = d.v * ((x.v * i.fxNow.rate) / (xa * i.fxAnchor.rate));
  } else {
    variant = "LINEAR_BETA_NO_FX";
    fair = d.v + p.betaLinesPerUsd * (x.v - xa);
    warnings.push("نرخ USD/IRR در دسترس نیست: مدل فرض می‌کند نرخ ارز در این بازه ثابت است؛ حرکت ناشی از ارز به‌صورت خطا دیده می‌شود.");
  }
  const residual = fair - d.v;
  return {
    ok: true,
    value: {
      variant,
      fxMissing: variant === "LINEAR_BETA_NO_FX",
      priorOnly,
      xauNow: x.v,
      xauNowPublishedAt: x.t,
      xauAnchor: xa,
      daryaNow: d.v,
      daryaChangedAt: d.t,
      fairValue: fair,
      residualLines: residual,
      xauMoveSinceAnchor: x.v - xa,
      expectedRemainingLines: residual * p.captureCoefficient,
      uncertaintyLines: p.predictionRmseLines,
      warningsFa: warnings,
    },
  };
}

/**
 * Conservative update of the capture coefficient from out-of-sample evidence:
 * realised/predicted ratio on validation data; increases limited to +maxStep, decreases free;
 * fewer than minSamples → unchanged.
 */
export function updateCapture(current: number, realisedOverPredicted: readonly number[], minSamples = 30, maxStep = 0.1): { value: number; changed: boolean; reason: string } {
  const v = realisedOverPredicted.filter(Number.isFinite);
  if (v.length < minSamples) return { value: current, changed: false, reason: "INSUFFICIENT_SAMPLES" };
  const s = [...v].sort((a, b) => a - b);
  const median = s[Math.floor(s.length / 2)] as number;
  const target = Math.max(0, Math.min(1, current * median));
  const next = target > current ? Math.min(target, current + maxStep) : target;
  return { value: next, changed: next !== current, reason: target > current ? "INCREASE_CAPPED" : "DECREASE" };
}
