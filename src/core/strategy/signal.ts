/**
 * Signal construction and validation (1.0 spec §6, §8; 1.1 remediation spec §7). Pure. Nothing here
 * touches the page.
 *
 *   ExpectedGross      = ExpectedCapturableCorrection = |Residual × CaptureCoefficient|      (lines)
 *   TotalCosts         = Spread(round trip) + Commission + Slippage + OtherCosts               (lines)
 *   UncertaintyPenalty = ModelError + TimingError + SourceError                               (lines)
 *       ModelError  = k × out-of-sample prediction RMSE (× FX alignment factor upstream)
 *       TimingError = ExpectedGross × min(1, ExecutionLatency / RemainingOpportunityWindow)
 *                     (the share of the correction that may happen before the entry completes)
 *       SourceError = measured XAU source disagreement in lines (β × |Δprice between sources|);
 *                     unmeasured ⇒ 0 in the arithmetic BUT the signal is not autoTradeEligible
 *   ExpectedNet        = ExpectedGross − TotalCosts − UncertaintyPenalty
 *   EntryAllowed       = every condition holds AND ExpectedNet > RequiredSafetyMargin
 * Commission / slippage / other default to 0 because no value has been confirmed on the real page; the
 * 12-line round trip stays the only cost until then (115k vs 391k conflict documented in costs.ts).
 *
 * The model score is defined statistically: `modelScore` = Wilson 95 % LOWER bound of the
 * out-of-sample direction hit rate of the lag/β model (probability that the Darya move has the
 * predicted sign). It is null without OOS evidence, and then no signal is issued.
 */
import type { LagEstimate } from "../latency/lag";
import type { FairValueResult } from "../fair-value/model";
import type { Freshness } from "../market-data/types";

export type Direction = "BUY" | "SELL";

export type RejectionReason =
  | "OUNCE_NOT_FRESH"
  | "DARYA_STALE"
  | "LAG_MODEL_NOT_VALID"
  | "NO_OOS_EVIDENCE"
  | "SMALL_XAU_MOVE"
  | "GAP_WITHIN_ERROR"
  | "DIRECTION_INCONSISTENT"
  | "DARYA_ALREADY_MOVED"
  | "WINDOW_PASSED"
  | "INSUFFICIENT_TIME"
  | "NET_BELOW_MARGIN"
  | "UNCERTAINTY_UNKNOWN"
  | "HIGH_UNCERTAINTY"
  | "ACCOUNT_INVALID"
  | "POSITION_NOT_FLAT"
  | "FX_MISSING_NOT_ACKNOWLEDGED";

export const REJECTION_FA: Readonly<Record<RejectionReason, string>> = {
  OUNCE_NOT_FRESH: "دادهٔ اونس تازه نیست",
  DARYA_STALE: "قیمت مظنه کهنه است",
  LAG_MODEL_NOT_VALID: "مدل تأخیر معتبر نیست",
  NO_OOS_EVIDENCE: "شاهد خارج از نمونه برای مدل وجود ندارد",
  SMALL_XAU_MOVE: "حرکت اونس کوچک است",
  GAP_WITHIN_ERROR: "فاصلهٔ ارزش منصفانه در محدودهٔ خطاست",
  DIRECTION_INCONSISTENT: "جهت حرکت اونس و جهت اصلاح سازگار نیست",
  DARYA_ALREADY_MOVED: "مظنه بخش عمدهٔ حرکت را انجام داده است",
  WINDOW_PASSED: "زمان واکنش مورد انتظار گذشته است",
  INSUFFICIENT_TIME: "زمان کافی برای ورود و خروج نیست",
  NET_BELOW_MARGIN: "سود خالص مورد انتظار کمتر از هزینه و حاشیهٔ اطمینان است",
  UNCERTAINTY_UNKNOWN: "عدم‌قطعیت مدل نامشخص است",
  HIGH_UNCERTAINTY: "عدم‌قطعیت بالاست",
  ACCOUNT_INVALID: "حجم یا وجه تضمین معتبر نیست",
  POSITION_NOT_FLAT: "موقعیت باز یا نامشخص وجود دارد",
  FX_MISSING_NOT_ACKNOWLEDGED: "نرخ ارز در دسترس نیست و مدل بدون ارز تأیید نشده است",
};

export interface SignalConfig {
  readonly minXauMoveUsd: number;
  /** Residual must exceed z × uncertainty (lines). */
  readonly gapZ: number;
  /** Penalty = k × uncertainty (lines). */
  readonly uncertaintyK: number;
  /** Max acceptable uncertainty as a fraction of |expected gross|. */
  readonly maxUncertaintyRatio: number;
  readonly executionTimeMs: number;
  readonly maxValidityMs: number;
  readonly darySilenceMaxMs: number;
  /** LINEAR_BETA_NO_FX allowed only if the operator acknowledged the FX gap. */
  readonly allowNoFxModel: boolean;
}

export const DEFAULT_SIGNAL_CONFIG: SignalConfig = {
  minXauMoveUsd: 1.0,
  gapZ: 2,
  uncertaintyK: 1,
  maxUncertaintyRatio: 0.75,
  executionTimeMs: 10_000,
  maxValidityMs: 60_000,
  darySilenceMaxMs: 10 * 60_000,
  // 1.1 remediation §4.2: the no-FX model is a statistical assumption; off by default. Even when the
  // owner enables it (after independent validation), it only produces DRY-RUN signals: a signal from
  // the no-FX or prior-only model is never eligible for automatic demo trading (autoTradeEligible=false).
  allowNoFxModel: false,
};

/**
 * SIMULATION / RESEARCH ONLY: the no-FX model may be evaluated on recorded data to measure whether an
 * edge exists at all. Signals produced with it carry fxMissing=true ⇒ autoTradeEligible=false, so they
 * can never reach the executor even if this config leaked into the live path.
 */
export const RESEARCH_SIM_SIGNAL_CONFIG: SignalConfig = { ...DEFAULT_SIGNAL_CONFIG, allowNoFxModel: true };

export interface SignalInputs {
  readonly nowUtcMs: number;
  readonly ounceFreshness: Freshness;
  /** Known-time of the last XAU change (when the extension received it). */
  readonly xauChangeKnownAt: number;
  readonly xauChangePublishedAt: number;
  readonly fair: FairValueResult;
  readonly lag: Pick<LagEstimate, "lagMs" | "intervalMs" | "confidence" | "oos">;
  /** Darya change since the XAU anchor (lines). */
  readonly daryaChangeSinceAnchor: number;
  readonly roundTripCostLines: number;
  readonly safetyMarginLines: number;
  readonly accountValid: boolean;
  readonly positionFlat: boolean;
  /** Measured page/network execution latency (ms) when known; the configured value is the floor. */
  readonly measuredExecutionLatencyMs?: number | null;
  readonly commissionLines?: number | null;
  readonly slippageLines?: number | null;
  readonly otherCostLines?: number | null;
  /** Measured source disagreement in lines; null/absent ⇒ unmeasured (never auto-trade eligible). */
  readonly sourceErrorLines?: number | null;
}

export interface CostBreakdown {
  readonly expectedGrossLines: number;
  readonly spreadRoundTripLines: number;
  readonly commissionLines: number;
  readonly slippageLines: number;
  readonly otherCostLines: number;
  readonly totalCostLines: number;
  readonly modelErrorLines: number | null;
  readonly timingErrorLines: number;
  readonly sourceErrorLines: number;
  readonly sourceErrorMeasured: boolean;
  readonly uncertaintyPenaltyLines: number | null;
  readonly expectedNetLines: number | null;
  readonly requiredSafetyMarginLines: number;
}

export interface Signal {
  readonly id: string;
  readonly createdAtUtcMs: number;
  readonly expiresAtUtcMs: number;
  readonly direction: Direction;
  readonly xauPrice: number;
  readonly xauPublishedAtUtcMs: number;
  readonly daryaPrice: number;
  readonly xauChangeUsd: number;
  readonly daryaChangeLines: number;
  readonly estimatedLagMs: number;
  readonly lagIntervalMs: readonly [number, number];
  readonly fairGapLines: number;
  readonly expectedRemainingLines: number;
  readonly roundTripCostLines: number;
  readonly safetyMarginLines: number;
  readonly uncertaintyPenaltyLines: number;
  readonly breakdown: CostBreakdown;
  readonly explanationFa: string;
  readonly expectedNetLines: number;
  readonly modelScore: number;
  readonly modelScoreDefinition: string;
  readonly fxMissing: boolean;
  /** Prior-only parameters (β 20 lines/$ or capture 50 %) — never calibrated on real data. */
  readonly priorOnly: boolean;
  /**
   * May this signal be handed to the demo executor at all? false whenever FX is missing, any model
   * parameter is still a prior, or the source error is unmeasured. The gate (G9) refuses it otherwise.
   */
  readonly autoTradeEligible: boolean;
  readonly mode: "DRY_RUN_ONLY";
}

export interface SignalDecision {
  readonly signal: Signal | null;
  readonly rejections: readonly RejectionReason[];
  /** Computed numbers even when rejected (for the panel / log). */
  readonly expectedNetLines: number | null;
  /** ExecutionLatency used for the timing check (ms). */
  readonly executionLatencyMs: number;
  /** RemainingOpportunityWindow = end of the expected reaction interval − now (ms); null without a lag model. */
  readonly remainingOpportunityWindowMs: number | null;
  readonly breakdown: CostBreakdown;
  /** Persian explanation of the entry or of every rejection. */
  readonly explanationFa: string;
}

/** Wilson score lower bound (95 %). */
export function wilsonLower(successes: number, n: number, z = 1.96): number | null {
  if (!(n > 0) || successes < 0 || successes > n) return null;
  const p = successes / n;
  const den = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return (centre - margin) / den;
}

export function evaluateSignal(i: SignalInputs, cfg: SignalConfig = DEFAULT_SIGNAL_CONFIG): SignalDecision {
  const r: RejectionReason[] = [];
  const f = i.fair;
  if (i.ounceFreshness !== "FRESH") r.push("OUNCE_NOT_FRESH");
  if (i.nowUtcMs - f.daryaChangedAt > cfg.darySilenceMaxMs) r.push("DARYA_STALE");
  if (i.lag.confidence !== "OK" || i.lag.lagMs === null || i.lag.intervalMs === null) r.push("LAG_MODEL_NOT_VALID");
  const hit = i.lag.oos.directionHitRate;
  const nTest = i.lag.oos.testEvents;
  const score = hit === null ? null : wilsonLower(Math.round(hit * nTest), nTest);
  if (score === null || !i.lag.oos.passed) r.push("NO_OOS_EVIDENCE");
  if (f.fxMissing && !cfg.allowNoFxModel) r.push("FX_MISSING_NOT_ACKNOWLEDGED");
  if (Math.abs(f.xauMoveSinceAnchor) < cfg.minXauMoveUsd) r.push("SMALL_XAU_MOVE");
  const unc = f.uncertaintyLines;
  if (unc === null) r.push("UNCERTAINTY_UNKNOWN");
  else if (Math.abs(f.residualLines) <= cfg.gapZ * unc) r.push("GAP_WITHIN_ERROR");
  // Direction: the residual must point the same way as the XAU move (β > 0 relation).
  if (Math.sign(f.residualLines) !== Math.sign(f.xauMoveSinceAnchor) || f.residualLines === 0) r.push("DIRECTION_INCONSISTENT");
  // Darya already moved most of the way (≥ 80 % of the XAU-implied move).
  const implied = f.residualLines + i.daryaChangeSinceAnchor;
  if (implied !== 0 && i.daryaChangeSinceAnchor / implied >= 0.8) r.push("DARYA_ALREADY_MOVED");
  // Timing: the correction is expected within the lag interval after publication.
  // ExecutionLatency vs RemainingOpportunityWindow (spec §5.5, §7.7–7.8): the entry must be completed
  // (and an exit be possible) before the expected correction ends.
  let expires = i.nowUtcMs;
  const execLatency = Math.max(cfg.executionTimeMs, Number.isFinite(i.measuredExecutionLatencyMs) ? (i.measuredExecutionLatencyMs as number) : 0);
  let remaining: number | null = null;
  if (i.lag.intervalMs) {
    const windowEnd = i.xauChangePublishedAt + i.lag.intervalMs[1];
    remaining = windowEnd - i.nowUtcMs;
    if (remaining <= 0) r.push("WINDOW_PASSED");
    else if (remaining < 2 * execLatency) r.push("INSUFFICIENT_TIME");
    expires = Math.min(windowEnd - execLatency, i.nowUtcMs + cfg.maxValidityMs);
  }
  const gross = Math.abs(f.expectedRemainingLines);
  const nz = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const commission = nz(i.commissionLines);
  const slippage = nz(i.slippageLines);
  const other = nz(i.otherCostLines);
  const totalCosts = i.roundTripCostLines + commission + slippage + other;
  const modelError = unc === null ? null : cfg.uncertaintyK * unc;
  const timingError = remaining === null ? gross : remaining <= 0 ? gross : gross * Math.min(1, execLatency / remaining);
  const sourceMeasured = typeof i.sourceErrorLines === "number" && Number.isFinite(i.sourceErrorLines);
  const sourceError = sourceMeasured ? Math.abs(i.sourceErrorLines as number) : 0;
  const penalty = modelError === null ? null : modelError + timingError + sourceError;
  if (penalty !== null && gross > 0 && penalty / gross > cfg.maxUncertaintyRatio) r.push("HIGH_UNCERTAINTY");
  const net = penalty === null ? null : gross - totalCosts - penalty;
  const r1 = (x: number | null) => (x === null ? "نامشخص" : (Math.round(x * 10) / 10).toString());
  const breakdown: CostBreakdown = {
    expectedGrossLines: gross,
    spreadRoundTripLines: i.roundTripCostLines,
    commissionLines: commission,
    slippageLines: slippage,
    otherCostLines: other,
    totalCostLines: totalCosts,
    modelErrorLines: modelError,
    timingErrorLines: timingError,
    sourceErrorLines: sourceError,
    sourceErrorMeasured: sourceMeasured,
    uncertaintyPenaltyLines: penalty,
    expectedNetLines: net,
    requiredSafetyMarginLines: i.safetyMarginLines,
  };
  const arithmeticFa = `سود ناخالص قابل‌گرفتن ${r1(gross)} − هزینهٔ کل ${r1(totalCosts)} − جریمهٔ عدم‌قطعیت ${r1(penalty)} (مدل ${r1(modelError)}، زمان ${r1(timingError)}، منبع ${sourceMeasured ? r1(sourceError) : "اندازه‌گیری نشده"}) = ${r1(net)} خط؛ حاشیهٔ اطمینان لازم ${r1(i.safetyMarginLines)} خط`;
  if (net === null || net <= i.safetyMarginLines) r.push("NET_BELOW_MARGIN");
  if (!i.accountValid) r.push("ACCOUNT_INVALID");
  if (!i.positionFlat) r.push("POSITION_NOT_FLAT");

  if (r.length > 0 || net === null || penalty === null || score === null || i.lag.lagMs === null || i.lag.intervalMs === null) {
    return { signal: null, rejections: r, expectedNetLines: net, executionLatencyMs: execLatency, remainingOpportunityWindowMs: remaining, breakdown, explanationFa: `ورود رد شد: ${r.map((x) => REJECTION_FA[x]).join("؛ ")}. ${arithmeticFa}` };
  }
  return {
    signal: {
      id: `sig-${i.nowUtcMs}-${f.xauNowPublishedAt}`,
      createdAtUtcMs: i.nowUtcMs,
      expiresAtUtcMs: expires,
      direction: f.residualLines > 0 ? "BUY" : "SELL",
      xauPrice: f.xauNow,
      xauPublishedAtUtcMs: f.xauNowPublishedAt,
      daryaPrice: f.daryaNow,
      xauChangeUsd: f.xauMoveSinceAnchor,
      daryaChangeLines: i.daryaChangeSinceAnchor,
      estimatedLagMs: i.lag.lagMs,
      lagIntervalMs: i.lag.intervalMs,
      fairGapLines: f.residualLines,
      expectedRemainingLines: f.expectedRemainingLines,
      roundTripCostLines: i.roundTripCostLines,
      safetyMarginLines: i.safetyMarginLines,
      uncertaintyPenaltyLines: penalty,
      breakdown,
      explanationFa: `ورود مجاز (فقط پیشنهاد؛ اجرای خودکار ${!f.fxMissing && !f.priorOnly && sourceMeasured ? "واجد شرایط" : "مجاز نیست"}): ${arithmeticFa}`,
      expectedNetLines: net,
      modelScore: score,
      modelScoreDefinition: "کران پایین ویلسون ۹۵٪ نرخ درستی جهت پیش‌بینی در دادهٔ خارج از نمونه",
      fxMissing: f.fxMissing,
      priorOnly: f.priorOnly,
      autoTradeEligible: !f.fxMissing && !f.priorOnly && sourceMeasured,
      mode: "DRY_RUN_ONLY",
    },
    rejections: [],
    expectedNetLines: net,
    executionLatencyMs: execLatency,
    remainingOpportunityWindowMs: remaining,
    breakdown,
    explanationFa: `ورود مجاز: ${arithmeticFa}`,
  };
}

/**
 * Re-check right before (simulated) execution: an expired signal or an XAU reversal cancels it.
 * A cancelled signal is never executed without a fresh evaluateSignal.
 */
export function revalidate(s: Signal, nowUtcMs: number, latestXauMoveSinceSignal: number): { ok: true } | { ok: false; reason: "EXPIRED" | "XAU_REVERSED" } {
  if (nowUtcMs >= s.expiresAtUtcMs) return { ok: false, reason: "EXPIRED" };
  const dir = s.direction === "BUY" ? 1 : -1;
  if (latestXauMoveSinceSignal * dir < 0) return { ok: false, reason: "XAU_REVERSED" };
  return { ok: true };
}
