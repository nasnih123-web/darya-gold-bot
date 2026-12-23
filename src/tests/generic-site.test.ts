// 1.2 generic (owner-calibrated) sites: observer app on a FIXTURE page (jsdom), service-worker routing and
// sender validation, runtime script registration, dry-run signal, paper trading, and bundle safety.
// FIXTURE pages / values only; nothing here touches a real site.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { GenericApp } from "../extension/generic/generic-app";
import { createHandler, GENERIC_SITE_REQUESTS } from "../extension/background/handler";
import { HistoryDb } from "../storage/history-db";
import { MemoryBackend, TypedStore } from "../storage/kv";
import { SITES_KEYS } from "../sites/registry";
import { reconcileGenericScripts, scriptIdFor, type ScriptingApi } from "../extension/background/site-scripts";
import { genericSignal } from "../core/strategy/generic-signal";
import { expectancy, paperStep, type PaperTrade } from "../core/strategy/paper";
import { estimateLag, DEFAULT_LAG_CONFIG } from "../core/latency/lag";
import type { SeriesPoint } from "../core/market-data/align";
import type { Request, Response } from "../extension/messages";

const SITE = "https://fixture-gold.example";
const siteCfg = { origin: SITE, labelFa: "FIXTURE", pathPrefix: "", roundTripCost: 2, addedAtUtcMs: 0 };

async function handlerWithSite() {
  const kv = new TypedStore(new MemoryBackend());
  await kv.write(SITES_KEYS.sites, [siteCfg]);
  const factory = new IDBFactory();
  const h = createHandler({ kv, extensionOrigin: "chrome-extension://fx/", fetchJson: async () => ({ status: 500, json: null }), openDb: () => HistoryDb.open(factory) });
  return { kv, h, factory };
}

describe("service worker routing for generic sites", () => {
  it("a registered site may make only observation requests, for itself; unknown sites and DaryaGold get nothing", async () => {
    const { h } = await handlerWithSite();
    expect([...GENERIC_SITE_REQUESTS].sort()).toEqual(["GET_FEEDS", "SITE_ANALYSIS", "SITE_CONFIG", "SITE_RECORD"]);
    expect(await h({ type: "SITE_CONFIG" }, `${SITE}/trade`)).toEqual({ ok: true, site: siteCfg });
    expect(await h({ type: "SITE_CONFIG" }, "https://other.example/")).toEqual({ ok: false, error: "sender URL not allowed" });
    expect(await h({ type: "SITE_CONFIG" }, "https://daryagold.com/market/demo/mazaneh")).toEqual({ ok: false, error: "not a registered generic site" });
    // A generic site can never reach the execution document, trade records or the DaryaGold recorder.
    for (const t of ["EXEC_LOAD", "TRADES_LIST", "GET_ANALYSIS", "GET_OUNCE"] as const) expect((await h({ type: t } as Request, `${SITE}/`)).ok).toBe(false);
    expect((await h({ type: "RECORD_MAZANEH", sample: { tsUtcMs: 1, price: 1, kind: "DISPLAYED_INDICATIVE", selector: "x", seq: 1 } }, `${SITE}/`)).ok).toBe(false);
  });
  it("records samples under the SENDER's site id and analyses them (observation only, dry run)", async () => {
    const { h, factory } = await handlerWithSite();
    for (let i = 0; i < 5; i++) expect((await h({ type: "SITE_RECORD", sample: { tsUtcMs: 1_800_000_000_000 + i * 1000, price: 100 + i, selector: "#p", seq: i + 1 } }, `${SITE}/`)).ok).toBe(true);
    expect((await h({ type: "SITE_RECORD", sample: { tsUtcMs: 1, price: -5, selector: "#p", seq: 9 } }, `${SITE}/`)).ok).toBe(false);
    const db = await HistoryDb.open(factory);
    const rows = await db.siteRangeLatest(`generic:${SITE}`, 0, 2e12, 100);
    expect(rows.map((r) => r.price)).toEqual([100, 101, 102, 103, 104]);
    db.close();
    const a = (await h({ type: "SITE_ANALYSIS", spread: null }, `${SITE}/`)) as Extract<Response, { siteAnalysis: unknown }>;
    expect(a.ok).toBe(true);
    expect(a.siteAnalysis.siteId).toBe(`generic:${SITE}`);
    expect(a.siteAnalysis.decision.mode).toBe("DRY_RUN_ONLY");
    expect(a.siteAnalysis.decision.direction).toBeNull(); // no ounce, no calibrated lag ⇒ no signal
    expect(a.siteAnalysis.lag.confidence).toBe("INSUFFICIENT_DATA");
  });
});

describe("GenericApp on a FIXTURE page (jsdom)", () => {
  it("does nothing on a site the owner did not add", async () => {
    const dom = new JSDOM(`<body><span id=p>100</span></body>`, { url: "https://not-added.example/" });
    const app = new GenericApp({ doc: dom.window.document, win: dom.window as unknown as Window, kv: new TypedStore(new MemoryBackend()), send: async () => ({ ok: false, error: "sender URL not allowed" }) });
    expect(await app.init()).toBe(false);
    expect(dom.window.document.getElementById("dg-latency-bot-host")).toBeNull();
  });

  it("point-and-click calibration: the picking click never reaches the site; selector saved per origin; changes are sent", async () => {
    const dom = new JSDOM(`<body><div><span id=p>3,600</span></div><button id=buy>خرید</button></body>`, { url: `${SITE}/trade` });
    const doc = dom.window.document;
    let siteClicks = 0;
    doc.getElementById("buy")?.addEventListener("click", () => siteClicks++);
    doc.getElementById("p")?.addEventListener("click", () => siteClicks++);
    const sent: Request[] = [];
    const kv = new TypedStore(new MemoryBackend());
    const app = new GenericApp({
      doc,
      win: dom.window as unknown as Window,
      kv,
      refreshMs: 60_000,
      send: async (r) => {
        sent.push(r);
        if (r.type === "SITE_CONFIG") return { ok: true, site: siteCfg };
        return { ok: true };
      },
    });
    expect(await app.init()).toBe(true);
    expect(app.text()).toContain("کلیک روی این سایت غیرفعال است");
    app.picking = "price";
    (doc.getElementById("p") as HTMLElement).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(siteClicks).toBe(0);
    expect(app.cal.price).toBe("#p");
    expect(await kv.read(SITES_KEYS.calibration(SITE), (x: unknown): x is { price: string } => typeof x === "object")).toMatchObject({ price: "#p" });
    (doc.getElementById("p") as HTMLElement).textContent = "3,601";
    await new Promise((r) => setTimeout(r, 400));
    const rec = sent.filter((r) => r.type === "SITE_RECORD") as Extract<Request, { type: "SITE_RECORD" }>[];
    expect(rec.map((r) => r.sample.price)).toEqual([3600, 3601]);
    // Not picking: page clicks pass through untouched (the observer never intercepts them).
    (doc.getElementById("buy") as HTMLElement).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(siteClicks).toBe(1);
    app.stop();
  });
});

describe("runtime script registration", () => {
  it("registers exactly the added sites whose origin permission was granted; removes the rest; never touches other scripts", async () => {
    const registered = new Set<string>(["dg-generic-old", "someone-else"]);
    const granted = new Set<string>([SITE]);
    const calls: string[] = [];
    const api: ScriptingApi = {
      getRegistered: async () => [...registered].map((id) => ({ id })),
      register: async (s) => {
        for (const x of s) {
          calls.push(`reg ${x.id} ${x.matches.join(",")} ${x.js.join(",")}`);
          registered.add(x.id);
        }
      },
      unregister: async (ids) => {
        for (const id of ids) registered.delete(id);
        calls.push(`unreg ${ids.join(",")}`);
      },
      hasPermission: async (o) => granted.has(o),
    };
    const r = await reconcileGenericScripts([siteCfg, { ...siteCfg, origin: "https://no-permission.example" }], api);
    expect(r.registered).toEqual([scriptIdFor(SITE)]);
    expect(calls).toEqual(["unreg dg-generic-old", `reg ${scriptIdFor(SITE)} ${SITE}/* generic-content.js`]);
    expect(registered.has("someone-else")).toBe(true);
    granted.clear();
    await reconcileGenericScripts([siteCfg], api);
    expect(registered.has(scriptIdFor(SITE))).toBe(false);
  });
});

/** FIXTURE: ounce random walk every 1 s; site = 20 units/$ following 6 s later. */
function synth(n = 2400) {
  const t0 = 1_800_000_000_000;
  let s = 11;
  const r = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const xau: SeriesPoint[] = [];
  let px = 3600;
  for (let i = 0; i < n; i++) {
    px += r() < 0.5 ? -0.4 : 0.4;
    xau.push({ t: t0 + i * 1000, known: t0 + i * 1000 + 40, v: Math.round(px * 100) / 100 });
  }
  const site = xau.map((p) => ({ t: p.t + 6000, known: p.t + 6000, v: Math.round(p.v * 20) }));
  return { xau, site, end: t0 + n * 1000 };
}

describe("generic dry-run signal (same formula; thresholds not loosened)", () => {
  it("no owner cost ⇒ no signal; not-live feed ⇒ no signal", () => {
    const { xau, site, end } = synth(600);
    const lag = estimateLag(xau, site, end, { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 20, gridStepsMs: [1000, 5000] });
    expect(genericSignal(xau, site, lag, end, { roundTripCost: null, spread: null, feedSignalsAllowed: true }).direction).toBeNull();
    const d = genericSignal(xau, site, lag, end, { roundTripCost: 1, spread: null, feedSignalsAllowed: false });
    expect(d.direction).toBeNull();
    expect(d.rejectionsFa.join(" ")).toMatch(/منبع اونس زنده/);
    expect(d.mode).toBe("DRY_RUN_ONLY");
  });
  it("ExpectedNet = gross − cost − uncertainty must exceed a margin equal to the cost", () => {
    const { xau, site, end } = synth();
    const lag = estimateLag(xau, site, end - 3000, { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 20, gridStepsMs: [1000, 5000] });
    const d = genericSignal(xau, site, lag, end - 3000, { roundTripCost: 1, spread: 0.5, feedSignalsAllowed: true });
    expect(d.costUnits).toBe(1.5);
    expect(d.marginUnits).toBe(1.5);
    if (d.expectedNetUnits !== null && d.grossUnits !== null && d.uncertaintyUnits !== null) expect(d.expectedNetUnits).toBeCloseTo(d.grossUnits - 1.5 - d.uncertaintyUnits, 9);
    if (d.direction !== null) expect(d.expectedNetUnits as number).toBeGreaterThan(1.5);
  });
});

describe("paper trading: predicted vs realised per trade", () => {
  const T = 1_800_000_000_000;
  it("opens on a signal at the observed price, closes at the horizon, logs realised = move − cost", () => {
    const a = paperStep(null, { direction: "BUY", expectedNet: 3, cost: 1, horizonMs: 10_000 }, 100, "s", "u", T);
    expect(a.open).toMatchObject({ direction: "BUY", entryPrice: 100, predictedNet: 3, cost: 1, plannedExitAtUtcMs: T + 10_000, status: "OPEN", provenance: "PAPER_LIVE_DATA" });
    const b = paperStep(a.open, { direction: null, expectedNet: null, cost: null, horizonMs: null }, 103, "s", "u", T + 5_000);
    expect(b.close).toBeNull();
    const c = paperStep(a.open, { direction: null, expectedNet: null, cost: null, horizonMs: null }, 104, "s", "u", T + 10_000);
    expect(c.close).toMatchObject({ status: "CLOSED", exitPrice: 104, realisedNet: 3, closeReason: "HORIZON" });
  });
  it("an opposite signal closes early; SELL realised sign is correct", () => {
    const a = paperStep(null, { direction: "SELL", expectedNet: 2, cost: 1, horizonMs: 60_000 }, 100, "s", "u", T);
    const b = paperStep(a.open, { direction: "BUY", expectedNet: 2, cost: 1, horizonMs: 60_000 }, 97, "s", "u", T + 1000);
    expect(b.close).toMatchObject({ realisedNet: 2, closeReason: "OPPOSITE_SIGNAL" });
    expect(b.open?.direction).toBe("BUY");
  });
  it("expectancy is validated only with ≥ 30 closed trades and a positive 90 % lower bound", () => {
    const mk = (v: number, i: number): PaperTrade => ({ id: `${i}`, siteId: "s", direction: "BUY", openedAtUtcMs: i, entryPrice: 1, predictedNet: 1, cost: 0, plannedExitAtUtcMs: i, units: "u", status: "CLOSED", closedAtUtcMs: i, exitPrice: 1, realisedNet: v, closeReason: "HORIZON", provenance: "PAPER_LIVE_DATA" });
    expect(expectancy(Array.from({ length: 10 }, (_, i) => mk(1, i))).validated).toBe(false);
    expect(expectancy(Array.from({ length: 40 }, (_, i) => mk(i % 2 ? 1 : -1, i))).validated).toBe(false);
    expect(expectancy(Array.from({ length: 40 }, (_, i) => mk(1 + (i % 3) * 0.1, i))).validated).toBe(true);
    expect(expectancy([]).n).toBe(0);
  });
});

describe("generic bundle / source safety", () => {
  const files = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? files(join(d, f)) : [join(d, f)]));
  it("the generic modules import no executor, engine, gate or DaryaGold controller", () => {
    for (const f of [...files("src/extension/generic"), ...files("src/sites"), "src/core/strategy/generic-signal.ts", "src/core/strategy/paper.ts"]) {
      const code = readFileSync(f, "utf8");
      expect(code).not.toMatch(/from\s+["'][^"']*(dom-actuator|content\/app|execution\/engine|execution\/gate|open-trades)["']/);
      expect(code).not.toMatch(/\.click\s*\(|\bdispatchEvent\s*\(|\.focus\s*\(|requestSubmit|\.submit\s*\(/);
    }
  });
  it("built generic-content.js (if present) has no click, no dispatchEvent, no executor", () => {
    if (!existsSync("dist/generic-content.js")) return;
    const c = readFileSync("dist/generic-content.js", "utf8");
    expect(c).not.toMatch(/\.click\s*\(/);
    expect(c).not.toMatch(/\bdispatchEvent\s*\(/);
    expect(c).not.toMatch(/DomPageActuator|TradeEngine|requestEntry|requestClose/);
  });
});
