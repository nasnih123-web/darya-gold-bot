// Live analysis / chart / SW analysis messages. Stored rows here are FIXTURE data.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { JSDOM } from "jsdom";
import { liveAnalysis, chartPoints } from "../core/analysis/live";
import { buildChart } from "../extension/panel/panel";
import { createHandler } from "../extension/background/handler";
import { HistoryDb } from "../storage/history-db";
import { MemoryBackend, TypedStore } from "../storage/kv";
import { synthMarket } from "./fixtures/synthetic-market";
import type { MazanehSample, OunceQuote } from "../core/market-data/types";

const ALLOWED = "https://daryagold.com/market/demo/mazaneh";
const noAccount = { portfolioValue: null, blockedAmount: null, margin: null, volume: null, displayedSpreadLines: null };

describe("liveAnalysis", () => {
  it("with no data: everything unknown, no fake zero, signal rejected", () => {
    const a = liveAnalysis({ ounce: [], mazaneh: [] }, noAccount, Date.UTC(2026, 11, 23));
    expect(a.lag.lagSec).toBeNull();
    expect(a.lag.confidence).toBe("INSUFFICIENT_DATA");
    expect(a.fair).toBeNull();
    expect(a.decision.direction).toBeNull();
    expect(a.decision.expectedNetLines).toBeNull();
    expect(a.decision.rejectionsFa.length).toBeGreaterThan(0);
    expect(a.decision.mode).toBe("DRY_RUN_ONLY");
  });
  it("account unknown → no signal even with data", () => {
    const { xau, darya } = synthMarket({ seconds: 4 * 3600, trueLagS: 60, beta: 10, publishEveryS: 30, deliveryDelayS: 3, volPerS: 0.3, noiseLines: 0.5, seed: 3 });
    const ounce: OunceQuote[] = xau.map((p) => ({ sourceId: "FIXTURE", sourceName: "FIXTURE", price: p.v, kind: "DISPLAYED_INDICATIVE", bid: null, ask: null, updatedAtUtcMs: p.t, receivedAtUtcMs: p.known }));
    const maz: MazanehSample[] = darya.map((p, i) => ({ tsUtcMs: p.t, price: p.v, kind: "DISPLAYED_INDICATIVE", selector: "#FIXTURE", seq: i + 1 }));
    const a = liveAnalysis({ ounce, mazaneh: maz }, noAccount, xau[xau.length - 1]!.known + 1000);
    expect(a.lag.validEvents).toBeGreaterThan(100);
    expect(a.decision.direction).toBeNull();
    expect(a.decision.rejectionsFa.join(" ")).toMatch(/وجه تضمین|موقعیت/);
  });
});

describe("chart (real logged data only)", () => {
  it("shows a no-data message instead of drawing anything", () => {
    const doc = new JSDOM("").window.document;
    expect(buildChart(doc, null).textContent).toMatch(/هیچ دادهٔ ساختگی/);
    expect(buildChart(doc, { xau: [[1, 2]], darya: [], fromT: 0, toT: 10 }).querySelector("svg")).toBeNull();
  });
  it("draws step paths through the given points only (no interpolation)", () => {
    const doc = new JSDOM("").window.document;
    const c = buildChart(doc, { xau: [[0, 1], [5, 2], [9, 1.5]], darya: [[0, 10], [7, 12]], fromT: 0, toT: 10 });
    const paths = Array.from(c.querySelectorAll("path")).map((p) => p.getAttribute("d")!);
    expect(paths).toHaveLength(2);
    expect((paths[0]!.match(/H/g) ?? []).length).toBe(2);
    expect((paths[1]!.match(/H/g) ?? []).length).toBe(1);
  });
  it("chartPoints downsamples without inventing values", () => {
    const s = Array.from({ length: 1000 }, (_, i) => ({ t: i, known: i, v: i * 2 }));
    const pts = chartPoints(s, 0, 100);
    for (const [t, v] of pts) expect(v).toBe(t * 2);
  });
});

describe("service worker GET_CHART / GET_ANALYSIS", () => {
  it("answers from stored rows and only to the exact demo page", async () => {
    const t = Date.UTC(2026, 11, 23, 8, 0, 0);
    const factory = new IDBFactory();
    const db = await HistoryDb.open(factory);
    for (let i = 0; i < 20; i++) {
      await db.addOunce({ sourceId: "FIXTURE", sourceName: "FIXTURE", price: 2600 + i, kind: "DISPLAYED_INDICATIVE", bid: null, ask: null, updatedAtUtcMs: t - (20 - i) * 30_000, receivedAtUtcMs: t - (20 - i) * 30_000 + 2000 });
      await db.addMazaneh({ tsUtcMs: t - (20 - i) * 30_000 + 5000, price: 52_000 + i * 10, kind: "DISPLAYED_INDICATIVE", selector: "#FIXTURE", seq: i + 1 });
    }
    db.close();
    const handle = createHandler({ kv: new TypedStore(new MemoryBackend(), () => t), fetchJson: async () => ({ status: 500, json: null }), openDb: () => HistoryDb.open(factory), now: () => t });
    const c = await handle({ type: "GET_CHART", windowMs: 3600_000 }, ALLOWED);
    expect(c.ok && "chart" in c && c.chart.xau.length).toBe(20);
    const a = await handle({ type: "GET_ANALYSIS", account: noAccount }, ALLOWED);
    expect(a.ok && "analysis" in a && a.analysis.ounceRows).toBe(20);
    expect(await handle({ type: "GET_ANALYSIS", account: noAccount }, "https://daryagold.com/market/mazaneh")).toEqual({ ok: false, error: "sender URL not allowed" });
  });
});
