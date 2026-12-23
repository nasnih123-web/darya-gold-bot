// Dry-run simulation tests on FIXTURE synthetic markets. Hypothetical trades only.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkLimits, DEFAULT_EXIT, DEFAULT_WALK_FORWARD, simulate, walkForward, type SimConfig } from "../core/simulation/sim";
import { DEFAULT_COST_CONFIG } from "../core/accounting/costs";
import { RESEARCH_SIM_SIGNAL_CONFIG } from "../core/strategy/signal";
import { DEFAULT_LAG_CONFIG } from "../core/latency/lag";
import { synthMarket } from "./fixtures/synthetic-market";

const mk = (over: Partial<Parameters<typeof synthMarket>[0]> = {}) =>
  synthMarket({ seconds: 6 * 3600, trueLagS: 90, beta: 10, publishEveryS: 30, deliveryDelayS: 3, volPerS: 0.35, noiseLines: 0.5, seed: 11, ...over });

const goodLag = { lagMs: 90_000, intervalMs: [60_000, 120_000] as [number, number], confidence: "OK" as const, oos: { trainEvents: 300, testEvents: 200, betaTrain: 10, r2Test: 0.5, r2Train: 0.5, directionHitRate: 0.8, rmseLines: 2, passed: true } };

function cfg(xauStart: number, xauEnd: number, over: Partial<SimConfig> = {}): SimConfig {
  return {
    params: { betaLinesPerUsd: 10, betaSource: "CALIBRATED", captureCoefficient: 0.5, captureSource: "CALIBRATED", lagMs: 90_000, predictionRmseLines: 2 },
    lag: goodLag,
    cost: { ...DEFAULT_COST_CONFIG, roundTripSpreadLines: 3 },
    displayedSpreadLines: null,
    signal: RESEARCH_SIM_SIGNAL_CONFIG,
    exit: DEFAULT_EXIT,
    execDelayMs: 3000,
    volume: 1,
    startT: xauStart,
    endT: xauEnd,
    tzOffsetMin: 210,
    regimeThresholds: [2, 5],
    ...over,
  };
}

describe("simulate", () => {
  const { xau, darya } = mk();
  const rep = simulate(xau, darya, cfg(xau[0]!.t, xau[xau.length - 1]!.known));
  it("accounts for every opportunity and labels everything SIMULATION", () => {
    expect(rep.provenance).toBe("SIMULATION");
    expect(rep.opportunities).toBe(rep.signals + rep.rejected);
    expect(rep.tradeCount).toBeLessThanOrEqual(rep.signals);
    expect(rep.tradeCount).toBeGreaterThan(5);
    for (const t of rep.trades) {
      expect(t.provenance).toBe("SIMULATION");
      expect(t.entryKind).toBe("DISPLAYED_INDICATIVE");
      expect(t.netToman).toBeCloseTo(t.grossToman - t.costToman, 6);
      expect(t.holdMs).toBeLessThanOrEqual(DEFAULT_EXIT.maxHoldMs);
    }
  });
  it("reports gross/cost/net, max drawdown, hold, win rate, expectancy, by hour, by regime, prediction error", () => {
    expect(rep.netToman).toBeCloseTo(rep.grossToman - rep.costToman, 4);
    expect(rep.maxDrawdownToman).toBeGreaterThanOrEqual(0);
    expect(rep.avgHoldMs).not.toBeNull();
    expect(rep.winRate).not.toBeNull();
    expect(rep.expectancyToman).toBeCloseTo(rep.netToman / rep.tradeCount, 4);
    expect(Object.keys(rep.byHour).length).toBeGreaterThan(0);
    expect(Object.values(rep.byRegime).reduce((s, b) => s + b.trades, 0)).toBe(rep.tradeCount);
    expect(rep.predictionError.n).toBe(rep.tradeCount);
  });
  it("one position at a time: overlapping opportunities are rejected as POSITION_NOT_FLAT", () => {
    for (let i = 1; i < rep.trades.length; i++) expect(rep.trades[i]!.entryT).toBeGreaterThanOrEqual(rep.trades[i - 1]!.exitT);
  });
  it("an invalid lag model produces zero trades", () => {
    const r = simulate(xau, darya, cfg(xau[0]!.t, xau[xau.length - 1]!.known, { lag: { ...goodLag, confidence: "UNSTABLE" } }));
    expect(r.tradeCount).toBe(0);
    expect(r.rejectionsByReason.LAG_MODEL_NOT_VALID).toBe(r.opportunities - (r.rejectionsByReason.DARYA_STALE ?? 0));
  });
  it("realistic 12-line cost rejects most small opportunities (NET_BELOW_MARGIN)", () => {
    const r = simulate(xau, darya, cfg(xau[0]!.t, xau[xau.length - 1]!.known, { cost: DEFAULT_COST_CONFIG }));
    expect(r.rejectionsByReason.NET_BELOW_MARGIN ?? 0).toBeGreaterThan(0);
    expect(r.tradeCount).toBeLessThan(rep.tradeCount);
  });
});

describe("TP/SL vs cost (spec §9)", () => {
  it("default 500k/300k vs 276k round trip warns that the stop is tight", () => {
    expect(checkLimits(DEFAULT_EXIT, DEFAULT_COST_CONFIG, null, 1).join(" ")).toMatch(/حد ضرر/);
  });
  it("stop below cost is flagged", () => {
    expect(checkLimits({ ...DEFAULT_EXIT, stopLossToman: 200_000 }, DEFAULT_COST_CONFIG, null, 1)[0]).toMatch(/کمتر یا برابر/);
  });
});

describe("walk-forward (train / validation / out-of-sample)", () => {
  const lagCfg = { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 40 };
  it("splits chronologically and never activates on FIXTURE data", () => {
    const { xau, darya } = mk({ seconds: 10 * 3600 });
    const r = walkForward(xau, darya, 1, { ...DEFAULT_WALK_FORWARD, lagCfg, dataSource: "FIXTURE_TEST_DATA", cost: { ...DEFAULT_COST_CONFIG, roundTripSpreadLines: 3 } });
    expect(r.split.start).toBeLessThan(r.split.trainEnd);
    expect(r.split.trainEnd).toBeLessThan(r.split.validationEnd);
    expect(r.split.validationEnd).toBeLessThan(r.split.end);
    for (const t of r.test.trades) expect(t.entryT).toBeGreaterThanOrEqual(r.split.validationEnd);
    expect(r.activation.activate).toBe(false);
    expect(r.activation.reasonsFa.join(" ")).toMatch(/ساختگی/);
    expect(r.provenance).toBe("SIMULATION");
  });
  it("unrelated series: lag not calibrated, not activated", () => {
    const { xau, darya } = mk({ seconds: 8 * 3600, related: false });
    const r = walkForward(xau, darya, 1, { ...DEFAULT_WALK_FORWARD, lagCfg, dataSource: "REAL_LOGGED" });
    expect(r.params.betaSource).toBe("PRIOR");
    expect(r.activation.activate).toBe(false);
  });
  it("capture coefficient increase is capped (+0.1 max per calibration)", () => {
    const { xau, darya } = mk({ seconds: 10 * 3600 });
    const r = walkForward(xau, darya, 1, { ...DEFAULT_WALK_FORWARD, lagCfg, dataSource: "FIXTURE_TEST_DATA", cost: { ...DEFAULT_COST_CONFIG, roundTripSpreadLines: 3 } });
    expect(r.captureUpdate.to - r.captureUpdate.from).toBeLessThanOrEqual(0.1 + 1e-9);
  });
});

describe("analysis core is browser-independent", () => {
  const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
  it("src/core has no DOM / window / chrome usage", () => {
    for (const f of walk("src/core")) {
      const code = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code, f).not.toMatch(/\bdocument\.|\bwindow\.|\bchrome\.|querySelector/);
    }
  });
});
