// 1.1 remediation §7: event-driven signal lifecycle — no stale 30/60 s analysis can authorise an entry.
// All values are FIXTURE values.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { SignalTracker, SIGNAL_MODEL_VERSION, newSignalId, type DecisionInput, type SignalInputRefs } from "../core/strategy/signal-tracker";
import { evaluateSignal, RESEARCH_SIM_SIGNAL_CONFIG, DEFAULT_SIGNAL_CONFIG, type SignalInputs } from "../core/strategy/signal";
import { createHandler } from "../extension/background/handler";
import { HistoryDb } from "../storage/history-db";
import { MemoryBackend, TypedStore } from "../storage/kv";

const T = Date.UTC(2026, 11, 23, 8, 0, 0);
const IN = (o: Partial<SignalInputRefs> = {}): SignalInputRefs => ({ xauPublishedAtUtcMs: T, xauPrice: 2600, xauSourceId: "FIXTURE", daryaObservedAtUtcMs: T - 5000, daryaPrice: 52_000, fxPublishedAtUtcMs: null, fxRate: null, fxRateType: null, lagCalibratedAtUtcMs: T - 60_000, ...o });
const DEC = (o: Partial<DecisionInput> = {}): DecisionInput => ({ computedAtUtcMs: T + 1000, direction: "BUY", expectedNetLines: 20, expiresAtUtcMs: T + 30_000, autoTradeEligible: true, executionLatencyMs: 10_000, remainingOpportunityWindowMs: 50_000, rejectionsFa: [], inputs: IN(), ...o });
const ENV = { ounceFreshness: "FRESH" as const, daryaLastChangeAtUtcMs: T - 5000, fxValid: null };

function primed(): SignalTracker {
  let n = 0;
  const tr = new SignalTracker(undefined, () => `id${++n}`);
  tr.onXau(2600, T, T);
  tr.onDarya(T - 5000);
  expect(tr.apply(DEC(), T + 1000)).toBe("ACCEPTED");
  return tr;
}

describe("SignalTracker", () => {
  it("accepted signal carries a unique id, the model version, its inputs and an expiry", () => {
    const tr = primed();
    const s = tr.current(T + 2000, ENV)!;
    expect(s.id).toBe("id1");
    expect(s.modelVersion).toBe(SIGNAL_MODEL_VERSION);
    expect(s.inputs.xauPublishedAtUtcMs).toBe(T);
    expect(s.expiresAtUtcMs).toBe(T + 30_000);
  });
  it("unique ids", () => {
    const ids = new Set(Array.from({ length: 500 }, () => newSignalId(T)));
    expect(ids.size).toBe(500);
  });
  it("expiry cancels", () => {
    const tr = primed();
    expect(tr.current(T + 30_000, ENV)).toBeNull();
    expect(tr.state().lastCancel?.reason).toBe("EXPIRED");
  });
  it("an XAU move AGAINST the direction cancels immediately (XAU_REVERSED)", () => {
    const tr = primed();
    tr.onXau(2599.5, T + 3000, T + 3000);
    expect(tr.state().lastCancel?.reason).toBe("XAU_REVERSED");
    expect(tr.current(T + 3500, ENV)).toBeNull();
  });
  it("a new XAU publication in the SAME direction still makes the signal unusable until re-evaluated", () => {
    const tr = primed();
    tr.onXau(2601, T + 3000, T + 3000);
    expect(tr.current(T + 3100, ENV)).toBeNull();
    expect(tr.apply(DEC({ inputs: IN({ xauPublishedAtUtcMs: T + 3000, xauPrice: 2601 }) }), T + 3200)).toBe("ACCEPTED");
    expect(tr.current(T + 3300, ENV)).not.toBeNull();
  });
  it("a new mazaneh price makes the residual stale until re-evaluated", () => {
    const tr = primed();
    tr.onDarya(T + 4000);
    expect(tr.current(T + 4100, ENV)).toBeNull();
  });
  it("an FX change cancels (fair value must be recomputed)", () => {
    const tr = primed();
    tr.onFx(T + 2000, T + 2000);
    expect(tr.state().lastCancel?.reason).toBe("FX_CHANGED");
  });
  it("a decision built from OLDER inputs is refused (INPUTS_OUTDATED) — a slow evaluation cannot resurrect an old picture", () => {
    const tr = primed();
    tr.onXau(2601, T + 3000, T + 3000);
    expect(tr.apply(DEC(), T + 3500)).toBe("INPUTS_OUTDATED");
    expect(tr.current(T + 3600, ENV)).toBeNull();
  });
  it("a fresh decision without a direction cancels the previous signal", () => {
    const tr = primed();
    tr.onDarya(T + 4000);
    expect(tr.apply(DEC({ direction: null, expectedNetLines: null, expiresAtUtcMs: null, inputs: IN({ daryaObservedAtUtcMs: T + 4000 }) }), T + 4100)).toBe("NO_SIGNAL");
    expect(tr.state().lastCancel?.reason).toBe("NO_SIGNAL_IN_NEW_DECISION");
  });
  it.each([
    ["ounce not FRESH", { ...ENV, ounceFreshness: "AGING" as const }, "XAU_NOT_FRESH"],
    ["mazaneh stale", { ...ENV, daryaLastChangeAtUtcMs: T - 11 * 60_000 }, "DARYA_STALE"],
  ])("%s cancels", (_n, env, reason) => {
    const tr = primed();
    expect(tr.current(T + 2000, env)).toBeNull();
    expect(tr.state().lastCancel?.reason).toBe(reason);
  });
  it("signal that used FX is cancelled when FX becomes invalid", () => {
    let n = 0;
    const tr = new SignalTracker(undefined, () => `id${++n}`);
    tr.onXau(2600, T, T);
    tr.onFx(T - 1000, T);
    expect(tr.apply(DEC({ inputs: IN({ fxPublishedAtUtcMs: T - 1000, fxRate: 100_000, fxRateType: "FREE_MARKET_SELL" }) }), T + 1000)).toBe("ACCEPTED");
    expect(tr.current(T + 2000, { ...ENV, fxValid: false })).toBeNull();
    expect(tr.state().lastCancel?.reason).toBe("FX_INVALID");
  });
  it("freshForAction only returns a signal (re)applied at/after the pre-action recomputation", () => {
    const tr = primed();
    expect(tr.freshForAction(T + 5000, T + 4000, ENV)).toBeNull(); // applied at T+1000 < T+4000
    tr.apply(DEC(), T + 4500); // recomputation right before the action
    expect(tr.freshForAction(T + 5000, T + 4000, ENV)?.id).toBe("id1"); // same inputs ⇒ same id
  });
});

describe("ExecutionLatency vs RemainingOpportunityWindow (evaluateSignal)", () => {
  // Minimal valid inputs (FX-backed, calibrated) on FIXTURE values.
  const base = (o: Partial<SignalInputs> = {}): SignalInputs => ({
    nowUtcMs: T + 70_000,
    ounceFreshness: "FRESH",
    xauChangeKnownAt: T + 3000,
    xauChangePublishedAt: T,
    fair: { variant: "RATIO_WITH_FX", fxMissing: false, priorOnly: false, xauNow: 2610, xauNowPublishedAt: T, xauAnchor: 2600, daryaNow: 52_000, daryaChangedAt: T + 60_000, fairValue: 52_100, residualLines: 100, xauMoveSinceAnchor: 10, expectedRemainingLines: 50, uncertaintyLines: 3, warningsFa: [] },
    lag: { lagMs: 60_000, intervalMs: [50_000, 120_000], confidence: "OK", oos: { passed: true, directionHitRate: 0.75, testEvents: 120, rmseLines: 3, mae: 2 } as never },
    daryaChangeSinceAnchor: 0,
    roundTripCostLines: 12,
    safetyMarginLines: 4,
    accountValid: true,
    positionFlat: true,
    ...o,
  });
  it("reports both numbers and passes when the window is ample", () => {
    const d = evaluateSignal(base());
    expect(d.remainingOpportunityWindowMs).toBe(50_000);
    expect(d.executionLatencyMs).toBe(DEFAULT_SIGNAL_CONFIG.executionTimeMs);
    expect(d.rejections).toEqual([]);
  });
  it("a measured execution latency larger than the remaining window ⇒ INSUFFICIENT_TIME", () => {
    const d = evaluateSignal(base({ measuredExecutionLatencyMs: 30_000 }));
    expect(d.executionLatencyMs).toBe(30_000);
    expect(d.rejections).toContain("INSUFFICIENT_TIME");
  });
  it("window already over ⇒ WINDOW_PASSED", () => {
    expect(evaluateSignal(base({ nowUtcMs: T + 121_000 })).rejections).toContain("WINDOW_PASSED");
  });
  it("research config does not relax timing", () => {
    expect(evaluateSignal(base({ measuredExecutionLatencyMs: 30_000 }), RESEARCH_SIM_SIGNAL_CONFIG).rejections).toContain("INSUFFICIENT_TIME");
  });
});

describe("service worker: the decision is recomputed on every request (1.0 cached it for 60 s)", () => {
  it("a mazaneh row added 1 s later is reflected immediately in the decision inputs", async () => {
    let now = T;
    const factory = new IDBFactory();
    const db = await HistoryDb.open(factory);
    for (let i = 0; i < 20; i++) {
      await db.addOunce({ sourceId: "FIXTURE", sourceName: "FIXTURE", price: 2600 + i, kind: "DISPLAYED_INDICATIVE", bid: null, ask: null, updatedAtUtcMs: T - (20 - i) * 30_000, receivedAtUtcMs: T - (20 - i) * 30_000 + 2000 });
      await db.addMazaneh({ tsUtcMs: T - (20 - i) * 30_000 + 5000, price: 52_000 + i * 10, kind: "DISPLAYED_INDICATIVE", selector: "#FIXTURE", seq: i + 1 });
    }
    const noAccount = { portfolioValue: null, blockedAmount: null, margin: null, volume: null, displayedSpreadLines: null };
    const handle = createHandler({ kv: new TypedStore(new MemoryBackend(), () => now), fetchJson: async () => ({ status: 500, json: null }), openDb: async () => db, now: () => now });
    const a1 = await handle({ type: "GET_ANALYSIS", account: noAccount }, "https://daryagold.com/market/demo/mazaneh");
    if (!a1.ok || !("analysis" in a1)) throw new Error("no analysis");
    await db.addMazaneh({ tsUtcMs: T + 500, price: 52_500, kind: "DISPLAYED_INDICATIVE", selector: "#FIXTURE", seq: 99 });
    now = T + 1000;
    const a2 = await handle({ type: "GET_ANALYSIS", account: noAccount }, "https://daryagold.com/market/demo/mazaneh");
    if (!a2.ok || !("analysis" in a2)) throw new Error("no analysis");
    expect(a2.analysis.decision.inputs.daryaObservedAtUtcMs).toBe(T + 500);
    expect(a2.analysis.decision.inputs.daryaPrice).toBe(52_500);
    expect(a2.analysis.computedAtUtcMs).toBe(T + 1000);
    // the expensive lag calibration may be reused (≤ 5 min), and says when it was made
    expect(a2.analysis.lag.calibratedAtUtcMs).toBe(T);
  });
});
