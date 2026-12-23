// 1.2 delay decomposition on FIXTURE synthetic series (known injected lag), recording thinning and
// newest-rows reads. No real market data.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { decomposeDelays, medianWithCi, reactionPairs } from "../core/latency/delays";
import { estimateLag, DEFAULT_LAG_CONFIG, xauEvents } from "../core/latency/lag";
import type { SeriesPoint } from "../core/market-data/align";
import { HistoryDb } from "../storage/history-db";
import { FeedHub } from "../extension/background/feeds";
import { MemoryBackend, TypedStore } from "../storage/kv";
import type { OunceQuote } from "../core/market-data/types";

/** FIXTURE: ounce random walk published every 1 s (received +60 ms); site = 20 lines/$ of the ounce, observed `lagMs` later. */
function synth(lagMs: number, n = 1500, seed = 7) {
  let s = seed;
  const r = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const t0 = 1_800_000_000_000;
  const xau: SeriesPoint[] = [];
  let px = 3600;
  for (let i = 0; i < n; i++) {
    px += r() < 0.5 ? -0.3 : 0.3;
    xau.push({ t: t0 + i * 1000, known: t0 + i * 1000 + 60, v: Math.round(px * 100) / 100 });
  }
  const site: SeriesPoint[] = xau.map((p) => ({ t: p.t + lagMs, known: p.t + lagMs, v: Math.round(p.v * 20) }));
  return { xau, site };
}

describe("delay decomposition (FIXTURE synthetic series)", () => {
  it("dense overlapping moves: no isolated events ⇒ first-reaction is not credited (n = 0), half-reaction still estimated", () => {
    const { xau, site } = synth(8000);
    const lag = estimateLag(xau, site, xau[xau.length - 1]!.t + 9000, { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 20, gridStepsMs: [1000, 5000] });
    const { decomposition: D } = decomposeDelays(xau, site, lag);
    expect(D.observedReactionDelay.firstReaction.n).toBe(0);
    expect(D.observedReactionDelay.halfReactionMs).not.toBeNull();
  });

  it("recovers an injected 8 s reaction on isolated moves; feed ≈ 60 ms; actionable ≈ reaction − feed; floors and the not-exact statement are reported", () => {
    const { xau: dense, site: dsite } = synth(8000);
    // Keep every 30th publication ⇒ moves 30 s apart (isolated), same 8 s lag.
    const xau = dense.filter((_, i) => i % 30 === 0).map((p, i) => ({ ...p, v: 3600 + (i % 2 ? 1 : 0) + Math.floor(i / 2) * 0.5 }));
    void dsite;
    const site = xau.map((p) => ({ t: p.t + 8000, known: p.t + 8000, v: Math.round(p.v * 20) }));
    const lag = estimateLag(xau, site, xau[xau.length - 1]!.t + 9000, { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 40, gridStepsMs: [1000, 5000] });
    const { decomposition: D, pairs } = decomposeDelays(xau, site, lag);
    expect(D.feedDelay.medianMs).toBe(60);
    expect(D.observedReactionDelay.firstReaction.medianMs).toBe(8000);
    expect(D.observedReactionDelay.firstReaction.n).toBeGreaterThan(20);
    expect(D.actionableDelay.estimateMs).not.toBeNull();
    const ci = D.actionableDelay.ciMs;
    expect(ci).not.toBeNull();
    expect((ci as [number, number])[0]).toBeLessThanOrEqual(D.actionableDelay.estimateMs as number);
    expect(D.xauResolutionFloorMs).toBe(30_000);
    expect(D.combinedFloorMs).toBe(30_000);
    expect(D.exactnessFa).toMatch(/۱۰۰٪ دقیق/);
    expect(pairs.every((p) => p.observedReactionMs === null || p.actionableMs === (p.observedReactionMs as number) - 60)).toBe(true);
  });

  it("a site that never moves gives no reaction (null, no fabricated delay)", () => {
    const { xau } = synth(0, 200);
    const flat: SeriesPoint[] = [{ t: xau[0]!.t, known: xau[0]!.t, v: 1 }];
    const pairs = reactionPairs(xauEvents(xau), flat, 60_000, 0);
    expect(pairs.every((p) => p.observedReactionMs === null)).toBe(true);
    expect(medianWithCi([])).toEqual({ medianMs: null, ciMs: null, n: 0 });
  });

  it("only same-direction site changes count as a reaction", () => {
    const xau: SeriesPoint[] = [{ t: 0, known: 10, v: 100 }, { t: 1000, known: 1010, v: 101 }];
    const site: SeriesPoint[] = [{ t: 0, known: 0, v: 50 }, { t: 2000, known: 2000, v: 49 }, { t: 5000, known: 5000, v: 52 }];
    const [p] = reactionPairs(xauEvents(xau), site, 60_000, 0);
    expect(p?.observedReactionMs).toBe(4000);
    expect(p?.actionableMs).toBe(3990);
  });
});

describe("1.2 recording thinning and newest-rows reads", () => {
  it("FeedHub records at most one event per second of provider time for a sub-second source", async () => {
    const recorded: OunceQuote[] = [];
    const hub = new FeedHub({ kv: new TypedStore(new MemoryBackend()), ws: () => { throw new Error("no ws"); }, record: async (q) => void recorded.push(q) });
    // Pretend OKX is the selected source and push FIXTURE events every 250 ms.
    (hub.manager as unknown as { status: () => { selected: string } }).status = () => ({ selected: "okx/index-tickers/XAU-USD" });
    const base = 1_800_000_000_000;
    for (let i = 0; i < 12; i++) {
      await (hub as unknown as { onXau: (e: unknown) => Promise<void> }).onXau({ sourceId: "okx/index-tickers/XAU-USD", symbol: "XAUUSD", price: 3600 + i, bid: null, ask: null, sourceTimestampUtcMs: base + i * 250, publishedAtUtcMs: base + i * 250, receivedAtUtcMs: base + i * 250 + 30, receivedMonotonicMs: i, sequence: i + 1, isStale: false, connectionState: "LIVE", sourceQuality: "OK", flags: [] });
    }
    expect(recorded.map((q) => q.updatedAtUtcMs! - base)).toEqual([0, 1000, 2000]);
  });

  it("rangeLatest returns the newest rows (oldest first), not the oldest", async () => {
    const db = await HistoryDb.open(new IDBFactory());
    for (let i = 0; i < 30; i++) await db.addOunce({ sourceId: "FIXTURE", sourceName: "FIXTURE", price: 3600 + i, kind: "DISPLAYED_INDICATIVE", bid: null, ask: null, updatedAtUtcMs: 1000 + i, receivedAtUtcMs: 2000 + i });
    const rows = await db.rangeLatest<OunceQuote>("ounce", 0, 10_000, 5);
    expect(rows.map((r) => r.price)).toEqual([3625, 3626, 3627, 3628, 3629]);
    db.close();
  });
});
