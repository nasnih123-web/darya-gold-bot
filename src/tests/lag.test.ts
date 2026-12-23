// Lag-engine tests on FIXTURE synthetic markets (see fixtures/synthetic-market.ts).
import { coOccurrence, DEFAULT_LAG_CONFIG, estimateLag, eventStudy, resolutionLimit, xauEvents } from "../core/latency/lag";
import { synthMarket } from "./fixtures/synthetic-market";

const base = { seconds: 8 * 3600, beta: 10, publishEveryS: 30, deliveryDelayS: 3, volPerS: 0.08, noiseLines: 0.5, seed: 7 };
const cfg = { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 60 };

describe("estimateLag on FIXTURE data", () => {
  it("recovers a 90 s lag with an interval, sample count, quality and stability", () => {
    const { xau, darya } = synthMarket({ ...base, trueLagS: 90 });
    const e = estimateLag(xau, darya, 1, cfg);
    expect(e.lagMs).not.toBeNull();
    expect(Math.abs((e.lagMs as number) - 90_000)).toBeLessThan(35_000);
    expect(e.intervalMs).not.toBeNull();
    expect(e.intervalMs![0]).toBeLessThanOrEqual(e.lagMs as number);
    expect(e.intervalMs![1]).toBeGreaterThanOrEqual(e.lagMs as number);
    expect(e.validEvents).toBeGreaterThan(500);
    expect(e.eventStudy.plateauBeta).toBeGreaterThan(7);
    expect(e.fitQuality.peakCorr).toBeGreaterThan(e.fitQuality.corrThreshold as number);
    expect(e.oos.passed).toBe(true);
    expect(e.calibratedAtUtcMs).toBe(1);
    expect(["OK", "UNSTABLE", "UNCERTAIN"]).toContain(e.confidence);
  });

  it("repeated/stale ounce publications do not add events (no artificial power)", () => {
    const { xau, darya } = synthMarket({ ...base, seconds: 3 * 3600, trueLagS: 60 });
    const padded = xau.flatMap((p) => [p, { t: p.t + 10_000, known: p.known + 10_000, v: p.v }, { t: p.t + 20_000, known: p.known + 20_000, v: p.v }]);
    expect(xauEvents(padded).length).toBe(xauEvents(xau).length);
    expect(estimateLag(padded, darya, 1, cfg).validEvents).toBe(estimateLag(xau, darya, 1, cfg).validEvents);
  });

  it("too few events → INSUFFICIENT_DATA (no lag claimed as valid)", () => {
    const { xau, darya } = synthMarket({ ...base, seconds: 600, trueLagS: 60 });
    expect(estimateLag(xau, darya, 1, cfg).confidence).toBe("INSUFFICIENT_DATA");
  });

  it("unrelated Darya → not OK (rejected)", () => {
    const { xau, darya } = synthMarket({ ...base, seconds: 4 * 3600, trueLagS: 60, related: false });
    const e = estimateLag(xau, darya, 1, cfg);
    expect(e.confidence).not.toBe("OK");
  });

  it("a true 5 s lag behind a 30 s feed is flagged RESOLUTION_LIMITED", () => {
    const { xau, darya } = synthMarket({ ...base, trueLagS: 5 });
    const e = estimateLag(xau, darya, 1, cfg);
    expect(e.flags).toContain("RESOLUTION_LIMITED");
    expect(e.resolution.publicationCadenceMedianMs).toBe(30_000);
    expect(Math.round(e.resolution.quantizationSdMs as number)).toBe(8660);
  });
});

describe("components", () => {
  it("event study β rises to the plateau after the lag", () => {
    const { xau, darya } = synthMarket({ ...base, seconds: 4 * 3600, trueLagS: 60 });
    const es = eventStudy(xauEvents(xau), darya, [0, 30_000, 60_000, 120_000, 180_000], darya[darya.length - 1]!.t);
    const b = es.betaByHorizon.map((r) => r.beta as number);
    expect(b[0]!).toBeLessThan(b[4]! * 0.3);
    expect(b[4]!).toBeGreaterThan(7);
  });
  it("co-occurrence excess is positive for related series", () => {
    const { xau, darya } = synthMarket({ ...base, seconds: 4 * 3600, trueLagS: 20 });
    expect(coOccurrence(xauEvents(xau), darya, 180_000).excessRate!).toBeGreaterThan(0);
  });
  it("resolution report on empty input is null, not zero", () => {
    expect(resolutionLimit([]).publicationCadenceMedianMs).toBeNull();
  });
});
