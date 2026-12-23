// Fair-value + signal tests (spec §6, §8, §19 "راهبرد"). All numbers are FIXTURE values.
import { computeFairValue, PRIOR_PARAMS, updateCapture, type FairValueParams, type FairValueResult } from "../core/fair-value/model";
import { DEFAULT_SIGNAL_CONFIG, RESEARCH_SIM_SIGNAL_CONFIG, evaluateSignal, revalidate, wilsonLower, type SignalInputs } from "../core/strategy/signal";
import type { SeriesPoint } from "../core/market-data/align";

const T0 = Date.UTC(2026, 11, 23, 8, 0, 0);
const p = (s: number, v: number, knownDelayS = 0): SeriesPoint => ({ t: T0 + s * 1000, known: T0 + (s + knownDelayS) * 1000, v });
const calibrated: FairValueParams = { betaLinesPerUsd: 10, betaSource: "CALIBRATED", captureCoefficient: 0.5, captureSource: "CALIBRATED", lagMs: 60_000, predictionRmseLines: 3 };

describe("computeFairValue", () => {
  const xau = [p(0, 2600, 3), p(30, 2600, 3), p(90, 2610, 3)];
  const darya = [p(65, 52_000)];
  it("LINEAR_BETA_NO_FX: fair = darya + β·ΔXAU, FX gap reported explicitly", () => {
    const r = computeFairValue({ nowUtcMs: T0 + 94_000, xau, darya, params: calibrated });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.variant).toBe("LINEAR_BETA_NO_FX");
    expect(r.value.fxMissing).toBe(true);
    expect(r.value.residualLines).toBe(100);
    expect(r.value.expectedRemainingLines).toBe(50);
    expect(r.value.warningsFa.join()).toMatch(/USD\/IRR/);
  });
  it("no look-ahead: an XAU published but not yet received is ignored", () => {
    const r = computeFairValue({ nowUtcMs: T0 + 91_000, xau, darya, params: calibrated });
    expect(r.ok && r.value.xauNow).toBe(2600);
  });
  it("RATIO_WITH_FX uses FX when given; invalid FX is refused, not guessed", () => {
    const fx = (rate: number) => ({ rate, publishedAtUtcMs: T0, sourceId: "FIXTURE" });
    const r = computeFairValue({ nowUtcMs: T0 + 94_000, xau, darya, fxNow: fx(101_000), fxAnchor: fx(100_000), params: calibrated });
    expect(r.ok && r.value.variant).toBe("RATIO_WITH_FX");
    if (r.ok) expect(r.value.fairValue).toBeCloseTo(52_000 * ((2610 * 101_000) / (2600 * 100_000)), 6);
    expect(computeFairValue({ nowUtcMs: T0 + 94_000, xau, darya, fxNow: fx(101_000), fxAnchor: null, params: calibrated })).toEqual({ ok: false, reason: "FX_STALE_OR_INVALID" });
  });
  it("priors are flagged PRIOR_ONLY", () => {
    const r = computeFairValue({ nowUtcMs: T0 + 94_000, xau, darya, params: PRIOR_PARAMS });
    expect(r.ok && r.value.priorOnly).toBe(true);
  });
  it("capture coefficient never jumps up aggressively", () => {
    expect(updateCapture(0.5, Array(40).fill(1.8))).toMatchObject({ value: 0.6, reason: "INCREASE_CAPPED" });
    expect(updateCapture(0.5, Array(40).fill(0.5)).value).toBe(0.25);
    expect(updateCapture(0.5, Array(5).fill(2))).toMatchObject({ value: 0.5, changed: false });
  });
});

function goodFair(over: Partial<FairValueResult> = {}): FairValueResult {
  return {
    variant: "LINEAR_BETA_NO_FX", fxMissing: true, priorOnly: false, xauNow: 2610, xauNowPublishedAt: T0 + 60_000, xauAnchor: 2600,
    daryaNow: 52_000, daryaChangedAt: T0 + 10_000, fairValue: 52_100, residualLines: 100, xauMoveSinceAnchor: 10,
    expectedRemainingLines: 50, uncertaintyLines: 3, warningsFa: [], ...over,
  };
}
const goodLag = { lagMs: 60_000, intervalMs: [40_000, 90_000] as [number, number], confidence: "OK" as const, oos: { trainEvents: 300, testEvents: 120, betaTrain: 10, r2Test: 0.4, r2Train: 0.5, directionHitRate: 0.75, rmseLines: 3, passed: true } };
function inputs(over: Partial<SignalInputs> = {}): SignalInputs {
  return { nowUtcMs: T0 + 64_000, ounceFreshness: "FRESH", xauChangeKnownAt: T0 + 63_000, xauChangePublishedAt: T0 + 60_000, fair: goodFair(), lag: goodLag, daryaChangeSinceAnchor: 0, roundTripCostLines: 12, safetyMarginLines: 4, accountValid: true, positionFlat: true, ...over };
}

describe("evaluateSignal", () => {
  it("issues a DRY_RUN_ONLY signal with every §8 field when all conditions hold (FX-backed, calibrated ⇒ eligible)", () => {
    const fxFair = { ...inputs().fair, fxMissing: false, priorOnly: false, variant: "RATIO_WITH_FX" as const };
    const d = evaluateSignal(inputs({ fair: fxFair, sourceErrorLines: 0.5 }));
    expect(d.signal?.autoTradeEligible).toBe(true);
    expect(d.rejections).toEqual([]);
    const s = d.signal!;
    expect(s.direction).toBe("BUY");
    // §7: Net = Gross − TotalCosts − (ModelError + TimingError + SourceError)
    const timing = 50 * Math.min(1, d.executionLatencyMs / d.remainingOpportunityWindowMs!);
    expect(s.breakdown.timingErrorLines).toBeCloseTo(timing, 9);
    expect(s.expectedNetLines).toBeCloseTo(50 - 12 - (3 + timing + 0.5), 9);
    expect(s.explanationFa).toMatch(/سود ناخالص قابل‌گرفتن 50/);
    expect(evaluateSignal(inputs({ fair: fxFair })).signal?.autoTradeEligible).toBe(false); // source error unmeasured
    expect(s.modelScore).toBeCloseTo(wilsonLower(90, 120)!, 10);
    expect(s.expiresAtUtcMs).toBeGreaterThan(s.createdAtUtcMs);
    expect(s.mode).toBe("DRY_RUN_ONLY");
    for (const k of ["xauPrice", "xauPublishedAtUtcMs", "daryaPrice", "xauChangeUsd", "daryaChangeLines", "estimatedLagMs", "fairGapLines", "expectedRemainingLines", "roundTripCostLines", "safetyMarginLines", "expectedNetLines", "modelScore", "expiresAtUtcMs"]) expect(s).toHaveProperty(k);
  });
  const cases: [string, Partial<SignalInputs>, string][] = [
    ["small XAU move does not enter", { fair: goodFair({ xauMoveSinceAnchor: 0.3 }) }, "SMALL_XAU_MOVE"],
    ["no valid lag → rejected", { lag: { ...goodLag, confidence: "INSUFFICIENT_DATA" } }, "LAG_MODEL_NOT_VALID"],
    ["opportunity below cost + margin → rejected", { fair: goodFair({ expectedRemainingLines: 15, residualLines: 30 }) }, "NET_BELOW_MARGIN"],
    ["stale ounce stops trading", { ounceFreshness: "STALE" }, "OUNCE_NOT_FRESH"],
    ["estimate built on repeated samples (not significant) is not valid", { lag: { ...goodLag, confidence: "NOT_SIGNIFICANT" } }, "LAG_MODEL_NOT_VALID"],
    ["high uncertainty blocks entry", { fair: goodFair({ uncertaintyLines: 45 }) }, "HIGH_UNCERTAINTY"],
    ["unknown uncertainty blocks entry", { fair: goodFair({ uncertaintyLines: null }) }, "UNCERTAINTY_UNKNOWN"],
    ["gap within error band", { fair: goodFair({ uncertaintyLines: 60 }) }, "GAP_WITHIN_ERROR"],
    ["direction inconsistent", { fair: goodFair({ residualLines: -100, expectedRemainingLines: -50 }) }, "DIRECTION_INCONSISTENT"],
    ["Darya already moved", { daryaChangeSinceAnchor: 400 }, "DARYA_ALREADY_MOVED"],
    ["reaction window passed", { nowUtcMs: T0 + 200_000 }, "WINDOW_PASSED"],
    ["no OOS evidence", { lag: { ...goodLag, oos: { ...goodLag.oos, passed: false } } }, "NO_OOS_EVIDENCE"],
    ["account invalid", { accountValid: false }, "ACCOUNT_INVALID"],
    ["position open/unknown", { positionFlat: false }, "POSITION_NOT_FLAT"],
  ];
  it.each(cases)("%s", (_n, over, reason) => {
    const d = evaluateSignal(inputs(over));
    expect(d.signal).toBeNull();
    expect(d.rejections).toContain(reason);
  });
  it("§7 numeric: commission/slippage/other add to TotalCosts; rejection explains in Persian", () => {
    const fxFair = { ...inputs().fair, fxMissing: false, priorOnly: false, variant: "RATIO_WITH_FX" as const };
    const base = evaluateSignal(inputs({ fair: fxFair, sourceErrorLines: 0 }));
    const withCosts = evaluateSignal(inputs({ fair: fxFair, sourceErrorLines: 0, commissionLines: 2, slippageLines: 1.5, otherCostLines: 0.5 }));
    expect(withCosts.breakdown.totalCostLines).toBe(12 + 4);
    expect(withCosts.expectedNetLines! - base.expectedNetLines!).toBeCloseTo(-4, 9);
    const big = evaluateSignal(inputs({ fair: fxFair, sourceErrorLines: 0, slippageLines: 40 }));
    expect(big.signal).toBeNull();
    expect(big.rejections).toContain("NET_BELOW_MARGIN");
    expect(big.explanationFa).toMatch(/^ورود رد شد: .*سود خالص مورد انتظار کمتر از هزینه/);
  });
  it("1.1: the FX gap is a hard rejection BY DEFAULT (allowNoFxModel = false)", () => {
    expect(DEFAULT_SIGNAL_CONFIG.allowNoFxModel).toBe(false);
    const d = evaluateSignal(inputs());
    expect(d.signal).toBeNull();
    expect(d.rejections).toContain("FX_MISSING_NOT_ACKNOWLEDGED");
  });
  it("1.1: even when the owner enables the no-FX model, its signal is never eligible for automatic trading", () => {
    const d = evaluateSignal(inputs(), RESEARCH_SIM_SIGNAL_CONFIG);
    expect(d.signal).not.toBeNull();
    expect(d.signal!.fxMissing).toBe(true);
    expect(d.signal!.autoTradeEligible).toBe(false);
  });
});

describe("revalidate (expiry / reversal)", () => {
  const s = evaluateSignal(inputs(), RESEARCH_SIM_SIGNAL_CONFIG).signal!;
  it("expired signal is not executed", () => expect(revalidate(s, s.expiresAtUtcMs + 1, 0)).toEqual({ ok: false, reason: "EXPIRED" }));
  it("XAU reversal cancels the previous signal", () => expect(revalidate(s, s.createdAtUtcMs + 1000, -2)).toEqual({ ok: false, reason: "XAU_REVERSED" }));
  it("still valid otherwise", () => expect(revalidate(s, s.createdAtUtcMs + 1000, 1)).toEqual({ ok: true }));
  it("Wilson bound sanity", () => {
    expect(wilsonLower(0, 0)).toBeNull();
    expect(wilsonLower(50, 100)!).toBeLessThan(0.5);
  });
});
