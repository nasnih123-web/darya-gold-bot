// FX (USD/IRR and proxies), XAU–FX time alignment and the FX-aware fair value (spec §4, §6, §14 "تست نرخ ارز").
// All rates, prices and times are FIXTURE values.
import { WebSocketServer, WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { validateFx, sameSeries, toToman, DEFAULT_FX_VALIDATION, type FxRate } from "../core/market-data/fx/fx-rate";
import { alignFx, fxAsOf } from "../core/market-data/fx/fx-align";
import { parseNavasanItem, WallexUsdtProvider, wallexToFx } from "../core/market-data/fx/fx-sources";
import { fairValueReport, type FairValueParams } from "../core/fair-value/model";
import type { SeriesPoint } from "../core/market-data/align";
import type { PriceEvent, WsLike } from "../core/market-data/providers/provider-interface";

const T = Date.UTC(2026, 11, 23, 8, 0, 0);
const FX = (o: Partial<FxRate> = {}): FxRate => ({ symbol: "USD/IRR", market: "FIXTURE free market", rateType: "FREE_MARKET_CASH", side: "SELL", value: 100_000, unit: "TOMAN", sourceId: "FIXTURE/usd_sell", publishedAtUtcMs: T - 30_000, receivedAtUtcMs: T - 29_000, ...o });
const CFG = { ...DEFAULT_FX_VALIDATION, modelRateType: "FREE_MARKET_CASH" as const, modelSide: "SELL" as const };

describe("validateFx: rate types are never conflated", () => {
  it("valid free-market sell rate", () => expect(validateFx(FX(), T, CFG)).toMatchObject({ validation: "VALID", freshness: "FRESH", valueToman: 100_000 }));
  it("no model rate type chosen ⇒ every rate refused (no silent default)", () => expect(validateFx(FX(), T).validation).toBe("TYPE_NOT_ALLOWED"));
  it.each([
    ["official CBI", { rateType: "OFFICIAL_CBI" as const }],
    ["NIMA", { rateType: "NIMA_EXCHANGE_CENTER" as const }],
    ["USDT", { rateType: "USDT_EXCHANGE" as const, symbol: "USDT/IRR" as const }],
    ["buy side when the model uses sell", { side: "BUY" as const }],
  ])("%s is not accepted for a free-market-sell model", (_n, o) => expect(validateFx(FX(o), T, CFG).validation).toBe("TYPE_NOT_ALLOWED"));
  it("stale rate", () => expect(validateFx(FX({ publishedAtUtcMs: T - 6 * 60_000 }), T, CFG).validation).toBe("STALE"));
  it("missing publication time is a failure (never the receive time)", () => expect(validateFx(FX({ publishedAtUtcMs: null }), T, CFG).validation).toBe("MISSING_TIMESTAMP"));
  it("future publication time", () => expect(validateFx(FX({ publishedAtUtcMs: T + 60_000 }), T, CFG).validation).toBe("FUTURE_TIMESTAMP"));
  it("rial is normalised to toman; implausible values refused", () => {
    expect(toToman(1_000_000, "RIAL")).toBe(100_000);
    expect(validateFx(FX({ value: 1_000_000, unit: "RIAL" }), T, CFG)).toMatchObject({ validation: "VALID", valueToman: 100_000 });
    expect(validateFx(FX({ value: 5 }), T, CFG).validation).toBe("OUT_OF_BAND");
    expect(validateFx(FX({ value: Number.NaN }), T, CFG).validation).toBe("INVALID_VALUE");
  });
  it("buy and sell are different series", () => expect(sameSeries(FX(), FX({ side: "BUY" }))).toBe(false));
});

describe("alignFx: FX as of the decision time, no look-ahead, no old FX on a new XAU", () => {
  const series = [FX({ publishedAtUtcMs: T - 120_000, receivedAtUtcMs: T - 119_000, value: 99_000 }), FX({ publishedAtUtcMs: T - 30_000, receivedAtUtcMs: T - 29_000, value: 100_000 }), FX({ publishedAtUtcMs: T + 10_000, receivedAtUtcMs: T + 11_000, value: 101_000 })];
  it("picks the newest rate published AND received before the decision", () => {
    expect(fxAsOf(series, T)?.value).toBe(100_000);
    const lateReceipt = [FX({ publishedAtUtcMs: T - 1000, receivedAtUtcMs: T + 5000, value: 123_000 })];
    expect(fxAsOf(lateReceipt, T)).toBeNull();
  });
  it("valid alignment returns now + anchor rates and an uncertainty factor ≥ 1", () => {
    const a = alignFx({ series, decisionUtcMs: T, xauPublishedAtUtcMs: T - 2000, anchorUtcMs: T - 100_000 });
    expect(a.ok).toBe(true);
    if (a.ok) {
      expect(a.fxNow.value).toBe(100_000);
      expect(a.fxAnchor.value).toBe(99_000);
      expect(a.uncertaintyFactor).toBeGreaterThanOrEqual(1);
    }
  });
  it("stale FX at decision ⇒ invalid", () => expect(alignFx({ series: [series[0]!], decisionUtcMs: T + 10 * 60_000, xauPublishedAtUtcMs: T + 10 * 60_000, anchorUtcMs: T })).toMatchObject({ ok: false, reason: "FX_STALE_AT_DECISION" }));
  it("mixed rate types ⇒ invalid", () => expect(alignFx({ series: [FX(), FX({ rateType: "OFFICIAL_CBI" })], decisionUtcMs: T, xauPublishedAtUtcMs: T, anchorUtcMs: T - 1000 })).toMatchObject({ ok: false, reason: "MIXED_SERIES" }));
  it("no FX at the anchor ⇒ invalid", () => expect(alignFx({ series: [series[1]!], decisionUtcMs: T, xauPublishedAtUtcMs: T, anchorUtcMs: T - 200_000 })).toMatchObject({ ok: false, reason: "NO_FX_AT_ANCHOR" }));
  it("source outage (empty series) ⇒ invalid", () => expect(alignFx({ series: [], decisionUtcMs: T, xauPublishedAtUtcMs: T, anchorUtcMs: T })).toMatchObject({ ok: false, reason: "NO_FX" }));
});

describe("fairValueReport (§6)", () => {
  const p = (s: number, v: number): SeriesPoint => ({ t: T + s * 1000, known: T + s * 1000, v });
  const xau = [p(-300, 2600), p(-10, 2600)];
  const darya = [p(-60, 52_000)];
  const params: FairValueParams = { betaLinesPerUsd: 20, betaSource: "CALIBRATED", captureCoefficient: 0.5, captureSource: "CALIBRATED", lagMs: 30_000, predictionRmseLines: 4 };
  it("USD/IRR move with flat XAU: the FX model attributes the gap to FX (not to an ounce lag)", () => {
    const fx = [FX({ publishedAtUtcMs: T - 200_000, receivedAtUtcMs: T - 199_000, value: 100_000 }), FX({ publishedAtUtcMs: T - 20_000, receivedAtUtcMs: T - 19_000, value: 101_000 })];
    const r = fairValueReport({ nowUtcMs: T, xau, darya, params, fxSeries: fx, modelRateType: "FREE_MARKET_CASH" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.report.model).toBe("RATIO_WITH_FX");
    expect(r.report.FairValue).toBeCloseTo(52_000 * 1.01, 6);
    expect(r.report.Residual).toBeCloseTo(520, 6);
    expect(r.report.ExpectedRemainingCorrection).toBeCloseTo(260, 6);
    expect(r.report.CaptureCoefficient).toBe(0.5);
    expect(r.report.ObservedDaryaPrice).toBe(52_000);
    expect(r.report.PredictionUncertainty).toBeGreaterThanOrEqual(4);
    expect(r.report.autoSignalAllowed).toBe(true);
    // the no-FX model would see NO gap at all with flat XAU — the FX move would be invisible
    const noFx = fairValueReport({ nowUtcMs: T, xau, darya, params, fxSeries: null });
    expect(noFx.ok && noFx.report.Residual).toBe(0);
  });
  it("stale FX ⇒ no-FX model with a clear Persian warning and NO automatic signal", () => {
    const r = fairValueReport({ nowUtcMs: T, xau, darya, params, fxSeries: [FX({ publishedAtUtcMs: T - 20 * 60_000, receivedAtUtcMs: T - 20 * 60_000 })], modelRateType: "FREE_MARKET_CASH" });
    expect(r.ok && r.report.model).toBe("LINEAR_BETA_NO_FX");
    if (!r.ok) return;
    expect(r.report.autoSignalAllowed).toBe(false);
    expect(r.report.fx.reasonFa).toMatch(/کهنه/);
    expect(r.report.warningsFa.join(" ")).toMatch(/سیگنال خودکار صادر نمی‌شود/);
  });
  it("an FX series of another type than the model's is ignored (official ≠ free market)", () => {
    const r = fairValueReport({ nowUtcMs: T, xau, darya, params, fxSeries: [FX({ rateType: "OFFICIAL_CBI" })], modelRateType: "FREE_MARKET_CASH" });
    expect(r.ok && r.report.fx.used).toBe(false);
  });
  it("20 lines/$ and 50 % are PRIORS: prior-only parameters never allow an automatic signal", () => {
    const r = fairValueReport({ nowUtcMs: T, xau, darya, params: { ...params, betaSource: "PRIOR", captureSource: "PRIOR" }, fxSeries: null });
    expect(r.ok && r.report.autoSignalAllowed).toBe(false);
    expect(r.ok && r.report.warningsFa.join(" ")).toMatch(/فرض اولیه/);
  });
});

describe("FX source adapters", () => {
  const NAV = { usd_sell: { value: "100500", change: 100, timestamp: Math.floor((T - 60_000) / 1000), date: "FIXTURE" }, usd_buy: { value: "100300", change: 90, timestamp: Math.floor((T - 60_000) / 1000), date: "FIXTURE" }, harat_naghdi_sell: { value: "99000", timestamp: 1 } };
  it("Navasan buy and sell map to separate typed series; the provider timestamp (s) is kept", () => {
    const s = parseNavasanItem(NAV, "usd_sell", T)!;
    const b = parseNavasanItem(NAV, "usd_buy", T)!;
    expect(s).toMatchObject({ rateType: "FREE_MARKET_CASH", side: "SELL", value: 100_500, unit: "TOMAN", publishedAtUtcMs: Math.floor((T - 60_000) / 1000) * 1000, receivedAtUtcMs: T });
    expect(b.side).toBe("BUY");
    expect(sameSeries(s, b)).toBe(false);
  });
  it("unknown / regional items are refused rather than guessed", () => expect(parseNavasanItem(NAV, "harat_naghdi_sell", T)).toBeNull());
  it("Wallex USDT (FIXTURE WebSocket server): Centrifugo connect/subscribe, ping answered, trades typed as USDT_EXCHANGE", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.on("listening", () => r()));
    const got: string[] = [];
    wss.on("connection", (s) => {
      s.on("message", (m) => {
        const t = m.toString();
        got.push(t);
        const j = JSON.parse(t) as { id?: number };
        if (j.id === 1) s.send(JSON.stringify({ id: 1, connect: { client: "FIXTURE", ping: 25, pong: true } }));
        if (j.id === 2) {
          s.send(`${JSON.stringify({ id: 2, subscribe: {} })}\n{}`);
          s.send(JSON.stringify({ push: { channel: "public:USDTTMN@trade", pub: { data: { isBuyOrder: true, price: "92400", quantity: "1", timestamp: new Date(Date.now() - 400).toISOString() } } } }));
        }
      });
    });
    const p = new WallexUsdtProvider({ ws: (u) => new WebSocket(u) as unknown as WsLike, url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}` });
    const ev: PriceEvent[] = [];
    p.onEvent((e) => ev.push(e));
    p.start();
    const t0 = Date.now();
    while ((!ev.length || !got.includes("{}")) && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 10));
    p.stop();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
    expect(ev.length).toBe(1);
    expect(got).toContain("{}"); // ping answered
    const fx = wallexToFx(ev[0]!);
    expect(fx).toMatchObject({ rateType: "USDT_EXCHANGE", symbol: "USDT/IRR", side: "LAST_TRADE", value: 92_400, unit: "TOMAN" });
    expect(validateFx(fx, Date.now(), CFG).validation).toBe("TYPE_NOT_ALLOWED"); // USDT is not the dollar
  });
});
