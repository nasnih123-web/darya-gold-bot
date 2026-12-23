/**
 * Live analysis snapshot from REAL logged rows (no fixtures): data quality, lag estimate,
 * fair value and a DRY-RUN signal decision. Pure; the service worker feeds it stored rows.
 */
import { buildDaryaSeries, buildOunceSeries, qualityReport, type SeriesPoint } from "../market-data/align";
import type { MazanehSample, OunceQuote, Freshness } from "../market-data/types";
import { classifyFreshness } from "../market-data/ounce";
import { decomposeDelays, type DelayDecomposition } from "../latency/delays";
import { DEFAULT_LAG_CONFIG, estimateLag, type LagConfidence, type LagConfig, type LagEstimate, type LagFlag } from "../latency/lag";
import { SIGNAL_MODEL_VERSION, type SignalInputRefs } from "../strategy/signal-tracker";
import { fairValueReport, PRIOR_PARAMS, type FairValueParams } from "../fair-value/model";
import type { FxRate, FxRateType } from "../market-data/fx/fx-rate";
import { DEFAULT_COST_CONFIG, marginCheck, roundTripCostLines, type CostConfig } from "../accounting/costs";
import { DEFAULT_SIGNAL_CONFIG, evaluateSignal, REJECTION_FA, type Direction } from "../strategy/signal";

export interface AccountInputs {
  readonly portfolioValue: number | null;
  readonly blockedAmount: number | null;
  readonly margin: number | null;
  readonly volume: number | null;
  readonly displayedSpreadLines: number | null;
}

export interface LiveAnalysis {
  readonly computedAtUtcMs: number;
  readonly dataSource: "REAL_LOGGED";
  readonly ounceRows: number;
  readonly mazanehRows: number;
  readonly qualityWarningsFa: readonly string[];
  readonly lag: {
    readonly lagSec: number | null;
    readonly intervalSec: readonly [number, number] | null;
    readonly validEvents: number;
    readonly r2: number | null;
    readonly peakCorr: number | null;
    readonly confidence: LagConfidence;
    readonly flags: readonly LagFlag[];
    readonly reasonsFa: readonly string[];
    readonly publicationCadenceSec: number | null;
    readonly quantizationSdSec: number | null;
    readonly deliveryDelaySec: number | null;
    readonly oosPassed: boolean;
    readonly calibratedAtUtcMs: number;
  };
  /** 1.2: FeedDelay / ObservedReactionDelay / ActionableDelay with intervals and resolution floors. */
  readonly delays: DelayDecomposition;
  readonly fair: {
    readonly variant: string;
    readonly fxMissing: boolean;
    readonly priorOnly: boolean;
    readonly fairValue: number;
    readonly residualLines: number;
    readonly remainingLines: number;
    readonly xauMove: number;
    readonly fxUsed: boolean;
    readonly fxRateType: string | null;
    readonly fxReasonFa: string | null;
    readonly predictionUncertainty: number | null;
    readonly captureCoefficient: number;
    readonly warningsFa: readonly string[];
  } | null;
  /** Real-time feed gate (null = legacy 30 s HTTP source, never operational). */
  readonly feed: { readonly signalsAllowed: boolean; readonly blocksFa: readonly string[] } | null;
  readonly decision: {
    readonly direction: Direction | null;
    readonly expectedNetLines: number | null;
    readonly costLines: number;
    readonly safetyMarginLines: number;
    readonly expiresAtUtcMs: number | null;
    readonly rejectionsFa: readonly string[];
    readonly autoTradeEligible: boolean;
    readonly executionLatencyMs: number | null;
    readonly remainingOpportunityWindowMs: number | null;
    readonly modelVersion: string;
    /** Exact inputs of this decision (the tracker accepts it only when they are the newest). */
    readonly inputs: SignalInputRefs;
    readonly mode: "DRY_RUN_ONLY";
  };
  readonly ounceFreshness: Freshness;
}

export function liveAnalysis(
  rows: { ounce: readonly OunceQuote[]; mazaneh: readonly MazanehSample[] },
  account: AccountInputs,
  nowUtcMs: number,
  opts: {
    lagCfg?: LagConfig;
    cost?: CostConfig;
    lag?: LagEstimate;
    fxSeries?: readonly FxRate[];
    modelRateType?: FxRateType | null;
    feed?: { signalsAllowed: boolean; blocksFa: readonly string[] } | null;
    sourceErrorLines?: (betaLinesPerUsd: number) => number | null;
  } = {},
): LiveAnalysis {
  const lagCfg = opts.lagCfg ?? { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 100 };
  const cost = opts.cost ?? DEFAULT_COST_CONFIG;
  const o = buildOunceSeries(rows.ounce);
  const d = buildDaryaSeries(rows.mazaneh);
  const q = qualityReport(o, d);
  // The lag CALIBRATION (expensive, bootstrap) may be supplied from a cache; the DECISION below is always
  // recomputed from the freshest rows (1.1: no cached decision).
  const lag = opts.lag ?? estimateLag(o.series, d.series, nowUtcMs, lagCfg);
  const lastX = o.series[o.series.length - 1] ?? null;
  const lastD = d.series[d.series.length - 1] ?? null;
  const lastQuote = rows.ounce.length ? rows.ounce[rows.ounce.length - 1] : null;
  let inputs: SignalInputRefs = {
    xauPublishedAtUtcMs: lastX ? lastX.t : null,
    xauPrice: lastX ? lastX.v : null,
    xauSourceId: lastQuote ? lastQuote.sourceId : null,
    daryaObservedAtUtcMs: lastD ? lastD.t : null,
    daryaPrice: lastD ? lastD.v : null,
    fxPublishedAtUtcMs: null,
    fxRate: null,
    fxRateType: null,
    lagCalibratedAtUtcMs: lag.calibratedAtUtcMs,
  };
  const fresh = classifyFreshness(lastX ? { updatedAtUtcMs: lastX.t } : null, nowUtcMs);
  const params: FairValueParams =
    lag.confidence === "OK" && lag.eventStudy.plateauBeta !== null && lag.lagMs !== null
      ? { betaLinesPerUsd: lag.eventStudy.plateauBeta, betaSource: "CALIBRATED", captureCoefficient: PRIOR_PARAMS.captureCoefficient, captureSource: "PRIOR", lagMs: lag.lagMs, predictionRmseLines: lag.oos.rmseLines }
      : { ...PRIOR_PARAMS, predictionRmseLines: null };
  const rep = fairValueReport({ nowUtcMs, xau: o.series, darya: d.series, params, fxSeries: opts.fxSeries ?? null, modelRateType: opts.modelRateType ?? null });
  const fv = rep.ok ? ({ ok: true, value: rep.report.raw } as const) : ({ ok: false } as const);
  if (rep.ok && rep.report.fx.used) {
    inputs = { ...inputs, fxPublishedAtUtcMs: (opts.fxSeries ?? []).reduce<number | null>((m, r) => (r.sourceId === rep.report.fx.sourceId && r.publishedAtUtcMs !== null && r.publishedAtUtcMs <= nowUtcMs && (m === null || r.publishedAtUtcMs > m) ? r.publishedAtUtcMs : m), null), fxRate: null, fxRateType: rep.report.fx.rateType };
  }
  const feed = opts.feed ?? null;
  const costLines = roundTripCostLines("THEORETICAL", cost, account.displayedSpreadLines);
  const mc = marginCheck({ portfolioValue: account.portfolioValue, blockedAmount: account.blockedAmount, marginPerVolume: account.margin, volume: account.volume ?? 0 });
  let decision: LiveAnalysis["decision"] = { direction: null, expectedNetLines: null, costLines, safetyMarginLines: cost.safetyMarginLines, expiresAtUtcMs: null, rejectionsFa: ["دادهٔ کافی برای مدل ارزش منصفانه وجود ندارد"], autoTradeEligible: false, executionLatencyMs: null, remainingOpportunityWindowMs: null, modelVersion: SIGNAL_MODEL_VERSION, inputs, mode: "DRY_RUN_ONLY" };
  if (fv.ok && lastX) {
    const prevX = [...o.series].reverse().find((p) => p.v !== lastX.v) ?? null;
    const dAt = (t: number) => {
      let v: number | null = null;
      for (const p of d.series as SeriesPoint[]) if (p.t <= t) v = p.v;
      return v;
    };
    const dNow = dAt(nowUtcMs);
    const dPrev = prevX ? dAt(prevX.t) : null;
    const sd = evaluateSignal(
      {
        nowUtcMs,
        ounceFreshness: fresh,
        xauChangeKnownAt: lastX.known,
        xauChangePublishedAt: lastX.t,
        fair: fv.value,
        lag,
        daryaChangeSinceAnchor: dNow !== null && dPrev !== null ? (dNow - dPrev) * Math.sign(fv.value.residualLines || 1) : 0,
        roundTripCostLines: costLines,
        safetyMarginLines: cost.safetyMarginLines,
        accountValid: mc.ok,
        positionFlat: account.blockedAmount === 0,
        sourceErrorLines: opts.sourceErrorLines ? opts.sourceErrorLines(params.betaLinesPerUsd) : null,
      },
      DEFAULT_SIGNAL_CONFIG,
    );
    decision = {
      direction: sd.signal?.direction ?? null,
      expectedNetLines: sd.expectedNetLines,
      costLines,
      safetyMarginLines: cost.safetyMarginLines,
      expiresAtUtcMs: sd.signal?.expiresAtUtcMs ?? null,
      rejectionsFa: [...(feed && !feed.signalsAllowed ? [`منبع اونس لحظه‌ای عملیاتی نیست: ${feed.blocksFa.join("، ")}`] : []), ...(feed ? [] : ["منبع اونس ۳۰ ثانیه‌ای HTTP است و برای اجرای خودکار عملیاتی نیست"]), ...sd.rejections.map((r) => REJECTION_FA[r])],
      // Automatic eligibility needs FX + calibrated parameters + measured source error (signal) AND an
      // operational real-time feed (feed gate). The 30 s HTTP fallback is never operational.
      autoTradeEligible: (sd.signal?.autoTradeEligible ?? false) && feed !== null && feed.signalsAllowed && rep.ok && rep.report.autoSignalAllowed,
      executionLatencyMs: sd.executionLatencyMs,
      remainingOpportunityWindowMs: sd.remainingOpportunityWindowMs,
      modelVersion: SIGNAL_MODEL_VERSION,
      inputs,
      mode: "DRY_RUN_ONLY",
    };
  }
  const s = (ms: number | null) => (ms === null ? null : Math.round(ms / 100) / 10);
  const delays = decomposeDelays(o.series, d.series, lag).decomposition;
  return {
    computedAtUtcMs: nowUtcMs,
    delays,
    dataSource: "REAL_LOGGED",
    ounceRows: rows.ounce.length,
    mazanehRows: rows.mazaneh.length,
    qualityWarningsFa: q.warnings,
    lag: {
      lagSec: s(lag.lagMs),
      intervalSec: lag.intervalMs ? [s(lag.intervalMs[0]) as number, s(lag.intervalMs[1]) as number] : null,
      validEvents: lag.validEvents,
      r2: lag.fitQuality.r2AtLag,
      peakCorr: lag.fitQuality.peakCorr,
      confidence: lag.confidence,
      flags: lag.flags,
      reasonsFa: lag.reasonsFa,
      publicationCadenceSec: s(lag.resolution.publicationCadenceMedianMs),
      quantizationSdSec: s(lag.resolution.quantizationSdMs),
      deliveryDelaySec: s(lag.resolution.deliveryDelayMedianMs),
      oosPassed: lag.oos.passed,
      calibratedAtUtcMs: lag.calibratedAtUtcMs,
    },
    fair: fv.ok
      ? {
          variant: fv.value.variant,
          fxMissing: fv.value.fxMissing,
          priorOnly: fv.value.priorOnly,
          fairValue: fv.value.fairValue,
          residualLines: fv.value.residualLines,
          remainingLines: fv.value.expectedRemainingLines,
          xauMove: fv.value.xauMoveSinceAnchor,
          fxUsed: rep.ok && rep.report.fx.used,
          fxRateType: rep.ok ? rep.report.fx.rateType : null,
          fxReasonFa: rep.ok ? rep.report.fx.reasonFa : null,
          predictionUncertainty: rep.ok ? rep.report.PredictionUncertainty : null,
          captureCoefficient: params.captureCoefficient,
          warningsFa: rep.ok ? rep.report.warningsFa : [],
        }
      : null,
    feed,
    decision,
    ounceFreshness: fresh,
  };
}

/** Downsamples a step series for the chart (keeps first/last and real points only; no interpolation). */
export function chartPoints(series: readonly SeriesPoint[], fromT: number, max = 400): [number, number][] {
  const pts = series.filter((p) => p.t >= fromT).map((p) => [p.t, p.v] as [number, number]);
  if (pts.length <= max) return pts;
  const step = pts.length / max;
  const out: [number, number][] = [];
  for (let i = 0; i < max; i++) out.push(pts[Math.floor(i * step)] as [number, number]);
  out.push(pts[pts.length - 1] as [number, number]);
  return out;
}
