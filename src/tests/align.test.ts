// Alignment / data-quality tests. All series here are FIXTURE data built in the test.
import { alignAsOf, asOfIndex, buildDaryaSeries, buildOunceSeries, detectGaps, qualityReport, stats, type SeriesPoint } from "../core/market-data/align";
import type { MazanehSample, OunceQuote } from "../core/market-data/types";

const T0 = Date.UTC(2026, 11, 23, 8, 0, 0); // FIXTURE epoch
const q = (pubOffS: number | null, recvOffS: number, price: number): OunceQuote => ({
  sourceId: "FIXTURE",
  sourceName: "FIXTURE",
  price,
  kind: "DISPLAYED_INDICATIVE",
  bid: null,
  ask: null,
  updatedAtUtcMs: pubOffS === null ? null : T0 + pubOffS * 1000,
  receivedAtUtcMs: T0 + recvOffS * 1000,
});
const m = (offS: number, price: number, seq: number): MazanehSample => ({ tsUtcMs: T0 + offS * 1000, price, kind: "DISPLAYED_INDICATIVE", selector: "#FIXTURE", seq });

describe("buildOunceSeries", () => {
  it("uses updatedAt (not receive time), drops duplicates, counts missing timestamps", () => {
    const r = buildOunceSeries([q(0, 3, 2600), q(0, 18, 2600), q(30, 33, 2601), q(null, 40, 2602), q(60, 64, 2601)]);
    expect(r.series.map((p) => p.t - T0)).toEqual([0, 30_000, 60_000]);
    expect(r.series[0]!.known - T0).toBe(3000);
    expect(r.duplicateCount).toBe(1);
    expect(r.missingTimestampCount).toBe(1);
    expect(r.cadence.medianMs).toBe(30_000);
    expect(r.delay.medianMs).toBe(3000);
  });
  it("counts new-updatedAt-same-price as unchanged (they must not add statistical power)", () => {
    const r = buildOunceSeries([q(0, 1, 2600), q(30, 31, 2600), q(60, 61, 2600), q(90, 91, 2601)]);
    expect(r.unchangedPriceCount).toBe(2);
    expect(r.changeCadence.n).toBe(1);
    expect(r.changeCadence.medianMs).toBe(90_000);
  });
  it("flags future timestamps as clock skew and excludes them", () => {
    const r = buildOunceSeries([q(0, 1, 2600), q(40, 30, 2601)]);
    expect(r.futureTimestampCount).toBe(1);
    expect(r.series).toHaveLength(1);
    expect(r.localClockBehindAtLeastMs).toBe(10_000);
  });
  it("an older publication arriving later is not a new observation", () => {
    const r = buildOunceSeries([q(30, 31, 2601), q(0, 40, 2600)]);
    expect(r.nonMonotonicCount).toBe(1);
    expect(r.series.map((p) => p.v)).toEqual([2601]);
  });
});

describe("buildDaryaSeries", () => {
  it("dedupes repeats, detects lost samples by seq and invalid values", () => {
    const r = buildDaryaSeries([m(0, 52700, 1), m(1, 52700, 2), m(5, 52705, 4), m(9, Number.NaN, 5), m(12, 52702, 6)]);
    expect(r.series.map((p) => p.v)).toEqual([52700, 52705, 52702]);
    expect(r.duplicateCount).toBe(1);
    expect(r.missingBySeqCount).toBe(1);
    expect(r.invalidCount).toBe(1);
  });
  it("a new page session (seq restarts) is not counted as loss", () => {
    expect(buildDaryaSeries([m(0, 1, 5), m(1, 2, 6), m(100, 3, 1)]).missingBySeqCount).toBe(0);
  });
});

describe("as-of alignment (no look-ahead)", () => {
  const xau: SeriesPoint[] = [
    { t: T0, known: T0 + 3000, v: 2600 },
    { t: T0 + 30_000, known: T0 + 33_000, v: 2601 },
  ];
  it("a point is invisible before it was received, even if published earlier", () => {
    expect(asOfIndex(xau, T0 + 1000)).toBe(-1);
    expect(asOfIndex(xau, T0 + 3000)).toBe(0);
    expect(asOfIndex(xau, T0 + 31_000)).toBe(0); // published at 30s but received at 33s
    expect(asOfIndex(xau, T0 + 33_000)).toBe(1);
  });
  it("aligned rows never use a value from after the row time", () => {
    const darya: SeriesPoint[] = [
      { t: T0 + 2000, known: T0 + 2000, v: 52700 },
      { t: T0 + 40_000, known: T0 + 40_000, v: 52710 },
    ];
    const rows = alignAsOf(xau, darya, { stepMs: 1000, startT: T0, endT: T0 + 45_000, xauMaxAgeMs: 90_000, daryaMaxAgeMs: 600_000 });
    for (const r of rows) {
      if (r.xauAgeMs !== null) expect(r.xauAgeMs).toBeGreaterThanOrEqual(0);
      if (r.daryaAgeMs !== null) expect(r.daryaAgeMs).toBeGreaterThanOrEqual(0);
    }
    expect(rows.find((r) => r.t === T0 + 32_000)!.xau).toBe(2600);
    expect(rows.find((r) => r.t === T0 + 39_000)!.darya).toBe(52700);
    expect(rows.filter((r) => r.usable)[0]!.t).toBe(T0 + 3000);
  });
  it("stale values make a row unusable", () => {
    const rows = alignAsOf(xau, [{ t: T0, known: T0, v: 1 }], { stepMs: 10_000, startT: T0, endT: T0 + 200_000, xauMaxAgeMs: 90_000, daryaMaxAgeMs: 1e9 });
    expect(rows[rows.length - 1]!.usable).toBe(false);
  });
});

describe("gaps / stats / quality report", () => {
  it("detects long gaps relative to cadence", () => {
    const times = [0, 30, 60, 90, 400, 430].map((s) => T0 + s * 1000);
    expect(detectGaps(times)).toEqual([{ fromT: T0 + 90_000, toT: T0 + 400_000, durationMs: 310_000 }]);
  });
  it("stats on empty input are null, not zero", () => {
    expect(stats([])).toEqual({ n: 0, minMs: null, p10Ms: null, medianMs: null, p90Ms: null, maxMs: null });
  });
  it("reports the 30 s resolution limit and missing overlap in Persian", () => {
    const o = buildOunceSeries([q(0, 1, 2600), q(30, 31, 2601), q(60, 61, 2602)]);
    const d = buildDaryaSeries([m(500, 52700, 1)]);
    const rep = qualityReport(o, d);
    expect(rep.warnings.join(" ")).toMatch(/۳۰|30 ثانیه/);
    expect(rep.overlapStartT).toBeNull();
  });
});
