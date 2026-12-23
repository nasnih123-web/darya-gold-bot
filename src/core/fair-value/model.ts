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
import { alignFx, DEFAULT_ALIGN, type AlignConfig } from "../market-data/fx/fx-align";
import type { FxRate, FxRateType } from "../market-data/fx/fx-rate";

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

// ---------------------------------------------------------------------------------------------------
// 1.1 remediation §6: named fair-value report with FX aligned at the decision time.
// ---------------------------------------------------------------------------------------------------
export interface FairValueReport {
  readonly model: "RATIO_WITH_FX" | "LINEAR_BETA_NO_FX";
  readonly FairValue: number;
  readonly ObservedDaryaPrice: number;
  /** FairValue − ObservedDaryaPrice (lines). */
  readonly Residual: number;
  /** Residual × CaptureCoefficient (lines). */
  readonly ExpectedRemainingCorrection: number;
  /** OOS RMSE (lines) × FX alignment factor; null ⇒ unknown (entry refused). */
  readonly PredictionUncertainty: number | null;
  readonly CaptureCoefficient: number;
  readonly captureSource: "PRIOR" | "CALIBRATED";
  readonly betaLinesPerUsd: number;
  readonly betaSource: "PRIOR" | "CALIBRATED";
  readonly lastDaryaReactionAtUtcMs: number;
  readonly fx: {
    readonly used: boolean;
    readonly rateType: FxRateType | null;
    readonly sourceId: string | null;
    readonly ageMs: number | null;
    readonly skewMs: number | null;
    readonly uncertaintyFactor: number;
    readonly reasonFa: string | null;
  };
  /** false for the no-FX model or prior-only parameters: such a result never yields an automatic signal. */
  readonly autoSignalAllowed: boolean;
  readonly warningsFa: readonly string[];
  readonly raw: FairValueResult;
}

/**
 * Fair value from XAU, the ONE configured FX series aligned at `nowUtcMs`, empirical β / capture and the
 * time of the last Darya reaction. Without a valid aligned FX the no-FX model is reported with a clear
 * warning and `autoSignalAllowed = false`. Only data known at `nowUtcMs` is used (no look-ahead): the
 * caller validates predictions against FUTURE Darya prices only after that time has passed.
 */
export function fairValueReport(i: {
  nowUtcMs: number;
  xau: readonly SeriesPoint[];
  darya: readonly SeriesPoint[];
  params: FairValueParams;
  fxSeries?: readonly FxRate[] | null;
  modelRateType?: FxRateType | null;
  align?: AlignConfig;
}): { ok: true; report: FairValueReport } | { ok: false; reason: Extract<FairValueOutcome, { ok: false }>["reason"] } {
  const xi = asOfIndex(i.xau, i.nowUtcMs);
  const di = asOfIndex(i.darya, i.nowUtcMs);
  let fxInfo: FairValueReport["fx"] = { used: false, rateType: null, sourceId: null, ageMs: null, skewMs: null, uncertaintyFactor: 1, reasonFa: "نوع نرخ ارز برای مدل انتخاب نشده یا نرخی موجود نیست" };
  let fxNow: FxQuote | null = null;
  let fxAnchor: FxQuote | null = null;
  const series = (i.fxSeries ?? []).filter((r) => i.modelRateType && r.rateType === i.modelRateType);
  if (xi >= 0 && di >= 0 && i.modelRateType && series.length) {
    const x = i.xau[xi] as SeriesPoint;
    const d = i.darya[di] as SeriesPoint;
    const a = alignFx({ series, decisionUtcMs: i.nowUtcMs, xauPublishedAtUtcMs: x.t, anchorUtcMs: d.t - i.params.lagMs }, i.align ?? DEFAULT_ALIGN);
    if (a.ok) {
      const tom = (r: FxRate) => (r.unit === "RIAL" ? r.value / 10 : r.value);
      fxNow = { rate: tom(a.fxNow), publishedAtUtcMs: a.fxNow.publishedAtUtcMs as number, sourceId: a.fxNow.sourceId };
      fxAnchor = { rate: tom(a.fxAnchor), publishedAtUtcMs: a.fxAnchor.publishedAtUtcMs as number, sourceId: a.fxAnchor.sourceId };
      fxInfo = { used: true, rateType: i.modelRateType, sourceId: a.fxNow.sourceId, ageMs: a.fxAgeMs, skewMs: a.skewMs, uncertaintyFactor: a.uncertaintyFactor, reasonFa: null };
    } else fxInfo = { ...fxInfo, rateType: i.modelRateType, reasonFa: a.reasonFa };
  }
  const out = computeFairValue({ nowUtcMs: i.nowUtcMs, xau: i.xau, darya: i.darya, fxNow, fxAnchor, params: i.params });
  if (!out.ok) return { ok: false, reason: out.reason };
  const v = out.value;
  const warnings = [...v.warningsFa];
  if (!fxInfo.used && fxInfo.reasonFa) warnings.push(`مدل بدون نرخ ارز: ${fxInfo.reasonFa} — سیگنال خودکار صادر نمی‌شود.`);
  return {
    ok: true,
    report: {
      model: v.variant,
      FairValue: v.fairValue,
      ObservedDaryaPrice: v.daryaNow,
      Residual: v.residualLines,
      ExpectedRemainingCorrection: v.expectedRemainingLines,
      PredictionUncertainty: v.uncertaintyLines === null ? null : v.uncertaintyLines * fxInfo.uncertaintyFactor,
      CaptureCoefficient: i.params.captureCoefficient,
      captureSource: i.params.captureSource,
      betaLinesPerUsd: i.params.betaLinesPerUsd,
      betaSource: i.params.betaSource,
      lastDaryaReactionAtUtcMs: v.daryaChangedAt,
      fx: fxInfo,
      autoSignalAllowed: !v.fxMissing && !v.priorOnly,
      warningsFa: warnings,
      raw: { ...v, uncertaintyLines: v.uncertaintyLines === null ? null : v.uncertaintyLines * fxInfo.uncertaintyFactor },
    },
  };
}
