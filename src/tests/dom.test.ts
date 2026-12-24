// DOM-level unit tests in jsdom. Pages are FIXTURE HTML (see fixtures/demo-page.ts).
import "fake-indexeddb/auto";
import { JSDOM } from "jsdom";
import { verifyDemo } from "../extension/content/demo-verify";
import { EXT_HOST_ID, EXT_OWNED_ATTR, readAccount, readField, selectorFor } from "../extension/content/page-reader";
import { PriceWatcher } from "../extension/content/price-watcher";
import { ContentApp } from "../extension/content/app";
import { KEYS, MemoryBackend, TypedStore } from "../storage/kv";
import { MemoryExecRepo, MemoryExecStore } from "../storage/exec-repo";
import type { Request, Response } from "../extension/messages";
import type { MazanehSample } from "../core/market-data/types";
import type { LiveAnalysis } from "../core/analysis/live";
import type { Scheduler } from "../core/market-data/dedupe";
import { FIXTURE_REAL_STRUCTURE_PAGE } from "./fixtures/real-structure-page";
import { FIXTURE_CALIBRATION, FIXTURE_DEMO_PAGE, FIXTURE_NO_DEMO_PAGE } from "./fixtures/demo-page";

const DEMO_URL = "https://daryagold.com/market/demo/mazaneh";
const page = (html = FIXTURE_DEMO_PAGE, url = DEMO_URL) => new JSDOM(html, { url });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("verifyDemo", () => {
  it("verifies title + site breadcrumb link on the exact path", () => {
    const d = page();
    expect(verifyDemo(d.window.document, DEMO_URL)).toMatchObject({ verified: true, reason: "OK" });
  });
  it("fails on any other URL even if the demo label exists", () => {
    const d = page(FIXTURE_DEMO_PAGE, "https://daryagold.com/market/mazaneh");
    expect(verifyDemo(d.window.document, "https://daryagold.com/market/mazaneh").reason).toBe("URL");
  });
  it("a long paragraph mentioning دمو does not count", () => {
    const d = page(FIXTURE_NO_DEMO_PAGE);
    expect(verifyDemo(d.window.document, DEMO_URL).verified).toBe(false);
  });
  it("demo text inside extension elements (panel, logs) never counts", () => {
    const d = page(FIXTURE_NO_DEMO_PAGE);
    const doc = d.window.document;
    const host = doc.createElement("div");
    host.id = EXT_HOST_ID;
    host.innerHTML = "<span>دمو</span><h1>دمو معاملات مظنه</h1>";
    doc.body.appendChild(host);
    const other = doc.createElement("span");
    other.setAttribute(EXT_OWNED_ATTR, "x");
    other.textContent = "دمو";
    doc.body.appendChild(other);
    expect(verifyDemo(doc, DEMO_URL).verified).toBe(false);
    expect(verifyDemo(doc, DEMO_URL, `#${EXT_HOST_ID} span`).reason).not.toBe("OK");
    // On a page that passes title + breadcrumb, a calibrated indicator inside the extension is still rejected.
    const ok = page().window.document;
    const h2 = ok.createElement("div");
    h2.id = EXT_HOST_ID;
    h2.innerHTML = "<span>دمو معاملات مظنه</span>";
    ok.body.appendChild(h2);
    expect(verifyDemo(ok, DEMO_URL, `#${EXT_HOST_ID} span`).reason).toBe("CALIBRATED_IN_EXTENSION");
  });
  it("calibrated indicator must be unique, site-owned and contain دمو", () => {
    const doc = page().window.document;
    expect(verifyDemo(doc, DEMO_URL, ".acct-kind").verified).toBe(true);
    expect(verifyDemo(doc, DEMO_URL, "#mazaneh-price").reason).toBe("CALIBRATED_NO_DEMO_TEXT");
    expect(verifyDemo(doc, DEMO_URL, "b").reason).toBe("CALIBRATED_AMBIGUOUS");
    expect(verifyDemo(doc, DEMO_URL, ".nope").reason).toBe("CALIBRATED_MISSING");
  });
});

describe("readField / readAccount", () => {
  it("reads calibrated values", () => {
    const doc = page().window.document;
    expect(readField(doc, FIXTURE_CALIBRATION.mazanehPrice)).toMatchObject({ status: "OK", value: 52737 });
    const acc = readAccount(doc, FIXTURE_CALIBRATION);
    expect(acc.totalBalance.value).toBe(999_000_000);
    expect(acc.portfolioValue.value).toBe(1_000_000);
    expect(acc.blockedAmount.value).toBe(0);
    expect(acc.margin.value).toBe(2_300_000);
  });
  it("dash, missing, ambiguous, invalid selector, inside extension, uncalibrated", () => {
    const doc = page().window.document;
    doc.getElementById("mazaneh-price")!.textContent = "—";
    expect(readField(doc, "#mazaneh-price").status).toBe("DASH");
    expect(readField(doc, "#nope").status).toBe("MISSING");
    expect(readField(doc, "b").status).toBe("AMBIGUOUS");
    expect(readField(doc, "[[[").status).toBe("INVALID");
    expect(readField(doc, undefined).status).toBe("NOT_CALIBRATED");
    const host = doc.createElement("div");
    host.id = EXT_HOST_ID;
    host.innerHTML = '<span class="fake">۵۲٬۰۰۰</span>';
    doc.body.appendChild(host);
    expect(readField(doc, ".fake").status).toBe("INSIDE_EXTENSION");
  });
  it("reads input values and builds stable selectors", () => {
    const doc = page().window.document;
    const input = doc.querySelector("input")!;
    expect(selectorFor(input)).toBe('input[name="volume"]');
    expect(selectorFor(doc.getElementById("mazaneh-price")!)).toBe("#mazaneh-price");
    expect(readField(doc, selectorFor(input))).toMatchObject({ status: "OK", value: 1 });
  });
});

class ManualScheduler implements Scheduler {
  t = 1_766_448_000_000;
  q: Array<{ at: number; fn: () => void; id: number }> = [];
  id = 0;
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    this.q.push({ at: this.t + ms, fn, id: ++this.id });
    return this.id;
  };
  clearTimeout = (h: unknown) => {
    this.q = this.q.filter((x) => x.id !== h);
  };
  advance(ms: number) {
    this.t += ms;
    const due = this.q.filter((x) => x.at <= this.t);
    this.q = this.q.filter((x) => x.at > this.t);
    for (const x of due) x.fn();
  }
}

describe("PriceWatcher (MutationObserver + throttle + dedupe)", () => {
  it("records only real changes, throttles bursts, halts on dash", async () => {
    const d = page();
    const doc = d.window.document;
    const s = new ManualScheduler();
    const samples: MazanehSample[] = [];
    const statuses: string[] = [];
    const w = new PriceWatcher(doc, () => "#mazaneh-price", { onRead: (r) => statuses.push(r.status), onSample: (x) => samples.push(x) }, s, 250);
    w.start();
    s.advance(0);
    expect(samples.map((x) => x.price)).toEqual([52737]);
    const el = doc.getElementById("mazaneh-price")!;
    for (let i = 0; i < 20; i++) el.textContent = "۵۲٬۷۳۷"; // same value repeated
    await flush();
    s.advance(300);
    expect(samples.length).toBe(1);
    el.textContent = "۵۲٬۷۴۰";
    el.textContent = "۵۲٬۷۴۵";
    await flush();
    s.advance(300);
    expect(samples.map((x) => x.price)).toEqual([52737, 52745]); // burst coalesced to latest
    const readsBefore = statuses.length;
    el.textContent = "—";
    await flush();
    s.advance(300);
    expect(statuses.length).toBe(readsBefore + 1);
    expect(statuses.at(-1)).toBe("DASH");
    el.textContent = "۵۲٬۷۴۵";
    await flush();
    s.advance(300);
    expect(samples.map((x) => x.price)).toEqual([52737, 52745, 52745]); // valid again after dash = new observation
    w.stop();
  });
});

// One execution store per settings backend: a new app over the same backend = a page refresh.
const execStores = new WeakMap<MemoryBackend, MemoryExecStore>();
function execFor(backend: MemoryBackend): MemoryExecStore {
  let st = execStores.get(backend);
  if (!st) execStores.set(backend, (st = new MemoryExecStore()));
  return st;
}

function makeApp(dom: JSDOM, backend = new MemoryBackend(), sent: Request[] = []) {
  const s = new ManualScheduler();
  const send = async (req: Request): Promise<Response> => {
    sent.push(req);
    if (req.type === "GET_OUNCE") {
      return {
        ok: true,
        ounce: {
          quote: { sourceId: "FIXTURE", sourceName: "FIXTURE", price: 3607.02, kind: "DISPLAYED_INDICATIVE", bid: null, ask: null, updatedAtUtcMs: s.t - 5000, receivedAtUtcMs: s.t },
          freshness: "FRESH",
          fromCache: false,
          newObservation: true,
          lastError: null,
          backoffUntilUtcMs: null,
        },
      };
    }
    return { ok: true };
  };
  const app = new ContentApp({ doc: dom.window.document, win: dom.window as unknown as Window, send, kv: new TypedStore(backend, s.now), sched: s, heartbeatMs: 60_000, execRepo: new MemoryExecRepo(execFor(backend)) });
  return { app, s, backend, sent };
}

describe("ContentApp lifecycle", () => {
  it("does nothing outside the exact path: no panel, no messages", async () => {
    const dom = page(FIXTURE_DEMO_PAGE, "https://daryagold.com/market/mazaneh");
    const { app, sent } = makeApp(dom);
    await app.init();
    expect(dom.window.document.getElementById(EXT_HOST_ID)).toBeNull();
    expect(sent.length).toBe(0);
    await app.dispose();
  });

  it("injects exactly one panel on the demo path and re-mounts it after removal without duplicates", async () => {
    const dom = page();
    const doc = dom.window.document;
    const { app } = makeApp(dom);
    await app.init();
    expect(doc.querySelectorAll(`#${EXT_HOST_ID}`).length).toBe(1);
    app.panel.mount();
    app.panel.mount();
    expect(doc.querySelectorAll(`#${EXT_HOST_ID}`).length).toBe(1);
    doc.getElementById(EXT_HOST_ID)!.remove();
    await flush();
    expect(doc.querySelectorAll(`#${EXT_HOST_ID}`).length).toBe(1);
    // 1.3.1: a stale copy carrying THIS instance's own id is removed on mount() …
    const dup = doc.createElement("div");
    dup.id = EXT_HOST_ID;
    doc.body.appendChild(dup);
    app.panel.mount();
    expect(doc.querySelectorAll(`#${EXT_HOST_ID}`).length).toBe(1);
    expect(dup.isConnected).toBe(false);
    // … but another build's panel (≤1.3.0 shared id) is never touched (see multi-install.test.ts).
    const other = doc.createElement("div");
    other.id = "dg-latency-bot-host";
    doc.body.appendChild(other);
    await flush();
    app.panel.mount();
    expect(other.isConnected).toBe(true);
    expect(doc.querySelectorAll(`#${EXT_HOST_ID}`).length).toBe(1);
    await app.dispose();
  });

  it("SPA route change away removes the panel and halts; coming back re-injects", async () => {
    const dom = page();
    const doc = dom.window.document;
    const { app } = makeApp(dom, new MemoryBackend());
    await app.init();
    dom.window.history.pushState({}, "", "/market/mazaneh");
    app.route.check();
    await flush();
    expect(doc.getElementById(EXT_HOST_ID)).toBeNull();
    expect(app.active).toBe(false);
    dom.window.history.pushState({}, "", "/market/demo/mazaneh");
    app.route.check();
    await flush();
    expect(doc.querySelectorAll(`#${EXT_HOST_ID}`).length).toBe(1);
    await app.dispose();
  });

  it("collects, then halts on a dash price; unreadable values show «نامشخص», not zero", async () => {
    const dom = page();
    const doc = dom.window.document;
    const backend = new MemoryBackend();
    await new TypedStore(backend).write(KEYS.calibration, { mazanehPrice: FIXTURE_CALIBRATION.mazanehPrice });
    const { app, s, sent } = makeApp(dom, backend);
    await app.init();
    await app.start();
    expect(app.state).toBe("COLLECTING");
    expect(sent.some((r) => r.type === "RECORD_MAZANEH")).toBe(true);
    const v = app.view();
    expect(v.account.portfolioValue).toBeNull(); // not calibrated → null → rendered as «نامشخص»
    const text = app.panel.shadowForTests!.textContent ?? "";
    expect(text).toContain("نامشخص");
    expect(app.haltReasons).toContain("ACCOUNT_UNREADABLE");
    doc.getElementById("mazaneh-price")!.textContent = "-";
    s.advance(1000);
    await app.tick();
    expect(app.state).toBe("HALTED");
    expect(app.haltReasons).toContain("PRICE_DASH");
    await app.dispose();
  });

  it("panel text never satisfies the demo check (closed shadow root + exclusion)", async () => {
    const dom = page(FIXTURE_NO_DEMO_PAGE);
    const { app } = makeApp(dom);
    await app.init();
    expect(app.panel.shadowForTests!.textContent).toContain("دمو");
    await app.tick();
    expect(app.demo.verified).toBe(false);
    expect(app.haltReasons).toContain("DEMO_NOT_VERIFIED");
    await app.dispose();
  });

  it("state survives reload: COLLECTING is restored as HALTED (re-verify first), emergency stop persists", async () => {
    const backend = new MemoryBackend();
    await new TypedStore(backend).write(KEYS.calibration, FIXTURE_CALIBRATION);
    const a1 = makeApp(page(), backend);
    await a1.app.init();
    await a1.app.start();
    expect(a1.app.state).toBe("COLLECTING");
    await a1.app.dispose(); // simulates page unload (state already persisted)
    expect(JSON.parse(execFor(backend).doc!.json).machine.state).toBe("HALTED"); // leaving the page halts
    // pre-0.5 installs kept the bot state in chrome.storage: it is migrated once into IndexedDB
    execStores.delete(backend);
    await new TypedStore(backend).write(KEYS.botState, { state: "COLLECTING", emergencyStop: false });
    const a2 = makeApp(page(), backend);
    await a2.app.init();
    expect(a2.app.state).toBe("HALTED");
    expect(a2.app.calibration).toEqual(FIXTURE_CALIBRATION);
    await a2.app.emergency();
    await a2.app.dispose();
    const a3 = makeApp(page(), backend);
    await a3.app.init();
    expect(a3.app.emergencyStop).toBe(true);
    await a3.app.tick();
    expect(a3.app.haltReasons).toContain("EMERGENCY_STOP");
    await a3.app.dispose();
  });

  it("restored dedupe state prevents counting the same price again after reload", async () => {
    const backend = new MemoryBackend();
    await new TypedStore(backend).write(KEYS.calibration, FIXTURE_CALIBRATION);
    await new TypedStore(backend).write(KEYS.lastMazaneh, { price: 52737, seq: 41, tsUtcMs: 1 });
    const { app, sent } = makeApp(page(), backend);
    await app.init();
    await app.start();
    expect(sent.filter((r) => r.type === "RECORD_MAZANEH").length).toBe(0);
    await app.dispose();
  });

  it("calibration click is swallowed and never reaches the site; extension-owned picks are ignored", async () => {
    const dom = page();
    const doc = dom.window.document;
    const backend = new MemoryBackend();
    const { app } = makeApp(dom, backend);
    await app.init();
    let siteSawClick = false;
    doc.querySelector(".buy")!.addEventListener("click", () => (siteSawClick = true));
    app.pickingFor = "portfolioValue";
    doc.querySelector('b[data-testid="portfolio"]')!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(app.calibration.portfolioValue).toBe('b[data-testid="portfolio"]');
    // Picking a non-numeric element is rejected.
    app.pickingFor = "margin";
    doc.querySelector(".buy")!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(app.calibration.margin).toBeUndefined();
    expect(siteSawClick).toBe(false);
    await flush();
    expect(await new TypedStore(backend).read(KEYS.calibration, (x): x is object => typeof x === "object")).toEqual({ portfolioValue: 'b[data-testid="portfolio"]' });
    await app.dispose();
  });

  it("picking the BUY button stores a fingerprint only: pointer/mouse/click never reach the site (window capture guard)", async () => {
    const dom = page();
    const doc = dom.window.document;
    const backend = new MemoryBackend();
    const { app } = makeApp(dom, backend);
    await app.init();
    const seen: string[] = [];
    for (const t of ["pointerdown", "mousedown", "mouseup", "click"]) {
      doc.querySelector(".buy")!.addEventListener(t, () => seen.push(t));
      dom.window.addEventListener(t, () => seen.push(`win-bubble-${t}`));
    }
    app.pickingFor = "buyButton";
    for (const t of ["pointerdown", "mousedown", "mouseup", "click"]) doc.querySelector(".buy")!.dispatchEvent(new dom.window.MouseEvent(t, { bubbles: true, cancelable: true }));
    expect(seen).toEqual([]);
    expect(app.controls.buyButton).toMatchObject({ tag: "BUTTON", text: "خرید" });
    expect(app.controlStatus.buyButton).toBe("OK");
    // DOM change → re-validation marks it CHANGED (must not be used).
    doc.querySelector(".buy")!.textContent = "خرید سریع";
    await app.tick();
    expect(app.controlStatus.buyButton).toBe("CHANGED");
    await app.dispose();
  });

  it("«پیشنهاد خودکار» on the real-structure FIXTURE stores validated hints, never the portfolio «بستن», never a trade-row close", async () => {
    const dom = page(FIXTURE_REAL_STRUCTURE_PAGE);
    const { app } = makeApp(dom);
    await app.init();
    await app.applyHints();
    expect(Object.keys(app.calibration).sort()).toEqual(["blockedAmount", "demoIndicator", "lineValue", "margin", "mazanehPrice", "portfolioValue", "spread", "totalBalance"]);
    expect(app.controls.buyButton?.text).toBe("خرید");
    expect(app.controls.sellButton?.text).toBe("فروش");
    expect(app.tradeClose).toBeNull(); // never suggested automatically
    expect(app.demo.verified).toBe(true);
    expect(app.lastRead?.value).toBe(52696);
    for (const fp of Object.values(app.controls)) expect(dom.window.document.querySelector(fp!.selector)!.classList.contains("pf-close")).toBe(false);
    await app.dispose();
  });
});

describe("Phase 5 account/risk section (integration, FIXTURE page = §10 example)", () => {
  it("999M total / 1M portfolio / 2.3M margin ⇒ panel shows no allowed volume; total balance is not a risk input", async () => {
    const backend = new MemoryBackend();
    await new TypedStore(backend).write(KEYS.calibration, FIXTURE_CALIBRATION);
    const { app } = makeApp(page(), backend);
    await app.init();
    await app.tick();
    const r = app.riskPanel()!;
    expect(r.allowedVolume).toBeNull();
    expect(r.usableCapital).toBe(1_000_000);
    expect(r.sizingFa).toContain("با محدودیت‌های فعلی هیچ حجمی مجاز نیست");
    expect(r.marginConfirmed).toBe(false);
    const text = app.panel.shadowForTests!.textContent ?? "";
    expect(text).toContain("مجاز نیست");
    expect(text).toContain("معنای «وجه تضمین» صفحه");
    await app.dispose();
  });

  it("profile choice and daily reset persist across a refresh (IndexedDB document), history kept", async () => {
    const backend = new MemoryBackend();
    await new TypedStore(backend).write(KEYS.calibration, FIXTURE_CALIBRATION);
    const a1 = makeApp(page(), backend);
    await a1.app.init();
    await a1.app.tick();
    await a1.app.risk.setProfile("CONSERVATIVE");
    await a1.app.risk.recordDryRun();
    await a1.app.risk.dailyReset();
    await a1.app.dispose();
    const a2 = makeApp(page(), backend);
    await a2.app.init();
    expect(a2.app.risk.settings.profileId).toBe("CONSERVATIVE");
    expect(a2.app.risk.ledger.dryRunEntries).toBe(0);
    expect(a2.app.risk.ledger.resets).toHaveLength(1);
    expect(a2.app.risk.ledger.resets[0]!.previous.dryRunEntries).toBe(1);
    await a2.app.dispose();
  });

  it("a failed execution-document write is surfaced as a storage error (blocks entries)", async () => {
    const backend = new MemoryBackend();
    const { app } = makeApp(page(), backend);
    await app.init();
    execFor(backend).failWrites = true;
    expect(await app.risk.setProfile("AGGRESSIVE")).toMatchObject({ ok: false });
    expect(app.risk.settings.profileId).toBe("BALANCED");
    await app.tick();
    expect(app.haltReasons).toContain("STORAGE_ERROR");
    await app.dispose();
  });

  it("settings form: manual volume, caps, zone and margin confirmation are validated and persisted; invalid input rejected", async () => {
    const backend = new MemoryBackend();
    await new TypedStore(backend).write(KEYS.calibration, FIXTURE_CALIBRATION);
    const { app } = makeApp(page(), backend);
    await app.init();
    await app.tick();
    const root = app.panel.shadowForTests!;
    const inputs = () => Array.from(root.querySelectorAll("details.cal label.row input")) as HTMLInputElement[];
    const save = () => Array.from(root.querySelectorAll("button")).find((b) => b.textContent === "ذخیرهٔ تنظیمات")!;
    let ins = inputs();
    ins[0]!.value = "۱";
    ins[3]!.value = "3";
    ins[7]!.value = "UTC";
    ins[8]!.checked = true;
    save().click();
    await flush();
    await flush();
    expect(app.risk.settings).toMatchObject({ volumeMode: "MANUAL", manualVolume: 1, dailyTradeCap: 3, tradingDayTimeZone: "UTC", marginIsPerUnitConfirmed: true });
    ins = inputs();
    ins[7]!.value = "Not/AZone";
    ins[2]!.value = "-5";
    save().click();
    await flush();
    await flush();
    expect(app.risk.settings.tradingDayTimeZone).toBe("UTC");
    expect(app.risk.settings.profiles.BALANCED.stopLossToman).toBe(300_000);
    expect(app.events.some((e) => e.text.includes("تنظیمات رد شد"))).toBe(true);
    await app.dispose();
  });
});

describe("controls in the panel (integration, DomPageActuator not ready)", () => {
  const press = (app: ContentApp, text: string) => {
    const b = Array.from(app.panel.shadowForTests!.querySelectorAll("button")).find((x) => (x.textContent ?? "").startsWith(text));
    if (!b) throw new Error(`button not found: ${text}`);
    b.click();
  };

  it("start → dry run → explicit arm is REFUSED while the executor is not ready (no owner declaration, no close-button calibration); nothing reaches the site", async () => {
    const dom = page();
    const doc = dom.window.document;
    const backend = new MemoryBackend();
    await new TypedStore(backend).write(KEYS.calibration, FIXTURE_CALIBRATION);
    const { app } = makeApp(dom, backend);
    await app.init();
    let siteClicks = 0;
    for (const sel of [".buy", ".sell"]) doc.querySelector(sel)!.addEventListener("click", () => (siteClicks += 1));
    const text = () => app.panel.shadowForTests!.textContent ?? "";
    expect(text()).toContain("اجرای دمو آماده نیست");
    expect(text()).toContain("اعلام مالک دربارهٔ اجازهٔ کتبی");
    expect(text()).toContain("بستن معامله» در ردیف «معاملات باز» کالیبره نشده");
    await app.start();
    expect(app.state).toBe("COLLECTING");
    await app.dryRun();
    expect(app.state).toBe("DRY_RUN");
    app.renderNow();
    const ack = app.panel.shadowForTests!.querySelector("input.ack") as HTMLInputElement;
    ack.value = "دمو";
    press(app, "فعال‌سازی صریح اجرای خودکار در دمو");
    await flush();
    await flush();
    expect(app.state).toBe("DRY_RUN");
    expect(app.events.some((e) => e.text.includes("فعال‌سازی دمو ممکن نیست"))).toBe(true);
    // a strategy signal in dry run: the gate is evaluated, nothing is clicked, real counter untouched
    app.analysis = { computedAtUtcMs: 1, decision: { direction: "BUY", expectedNetLines: 30, expiresAtUtcMs: Number.MAX_SAFE_INTEGER, costLines: 12, safetyMarginLines: 4, rejectionsFa: [], mode: "DRY_RUN_ONLY" }, lag: { lagSec: 60, reasonsFa: [], confidence: "OK", validEvents: 0, intervalSec: null, publicationCadenceSec: null, quantizationSdSec: null, deliveryDelaySec: null }, fair: null, qualityWarningsFa: [], ounceRows: 0, mazanehRows: 0 } as unknown as LiveAnalysis;
    await app.tick();
    expect(app.engine.lastGate?.ok).toBe(false); // margin semantics unconfirmed, volume unreadable, …
    expect(app.engine.lastGate?.failed).toEqual(expect.arrayContaining(["G5_ACCOUNT", "G7_VOLUME_MATCH"]));
    expect(app.risk.ledger.demoExecutions).toBe(0);
    expect(app.actuator.clicks).toBe(0);
    expect(siteClicks).toBe(0);
    expect(text()).toContain("دروازهٔ ۱۰ شرطی پیش از اقدام");
    press(app, "توقف اضطراری");
    await flush();
    await flush();
    expect(app.state).toBe("HALTED");
    expect(app.emergencyStop).toBe(true);
    await app.dispose();
  });

  it("a persisted OPEN position is restored as RECOVERY_REQUIRED and re-checked from the page before anything else; stop is refused meanwhile", async () => {
    const backend0 = new MemoryBackend();
    const s0 = execFor(backend0);
    const r0 = makeApp(page(FIXTURE_DEMO_PAGE, "https://daryagold.com/market/mazaneh"), backend0); // off-page: no tick runs
    await r0.app.init();
    await r0.app.store.update((d) => ({ ...d, machine: { ...d.machine, state: "OPEN", position: { tradeId: "x", volume: 1 } as never } }));
    const r1 = makeApp(page(FIXTURE_DEMO_PAGE, "https://daryagold.com/market/mazaneh"), backend0);
    await r1.app.init();
    expect(r1.app.state).toBe("RECOVERY_REQUIRED");
    expect(await r1.app.engine.stop()).toBe(false);
    expect(JSON.parse(s0.doc!.json).machine.position.tradeId).toBe("x");

    const backend = new MemoryBackend();
    await new TypedStore(backend).write(KEYS.calibration, FIXTURE_CALIBRATION);
    const a1 = makeApp(page(FIXTURE_DEMO_PAGE, "https://daryagold.com/market/mazaneh"), backend); // off-page writer: no tick
    await a1.app.init();
    // FIXTURE: write an OPEN machine state with a position whose page blocked amount was 2,300,000
    await a1.app.store.update((d) => ({
      ...d,
      machine: {
        ...d.machine,
        state: "OPEN",
        position: {
          tradeId: "fx-1", signalId: "s", side: "BUY", volume: 1, entryReason: "FIXTURE", strategyVersion: "t", model: "t", dataQuality: [],
          entryDisplayedPrice: 52_737, entryPriceKind: "DISPLAYED_INDICATIVE", bid: null, ask: null,
          before: { atUtcMs: 1, totalBalance: 999_000_000, portfolioValue: 1_000_000, blockedAmount: 0, margin: 2_300_000 },
          marginPerVolume: 2_300_000, expectedBlockedIncrease: 2_300_000, takeProfitToman: 500_000, stopLossToman: 300_000, estimatedCostToman: 276_000,
          entryRequestedAtUtcMs: 1, entryActuation: "SENT", confirmDeadlineUtcMs: 2, openedAtUtcMs: 3,
          afterOpen: { atUtcMs: 3, totalBalance: 999_000_000, portfolioValue: 1_000_000, blockedAmount: 2_300_000, margin: 2_300_000 },
          close: null, contamination: [],
        },
      },
    }));
    await a1.app.dispose();
    const dom = page();
    const a2 = makeApp(dom, backend);
    await a2.app.init();
    await a2.app.tick();
    // restored as RECOVERY_REQUIRED, then the first page read (blocked 0) finalized it: closed while offline
    expect(a2.app.engine.m.restoredFrom).toBe("OPEN");
    expect(a2.app.state).toBe("HALTED");
    expect(a2.app.engine.m.position).toBeNull();
    const trades = await new MemoryExecRepo(execFor(backend)).listTrades();
    expect(trades.map((t) => [t.id, t.pageConfirmation])).toEqual([["fx-1", "CLOSED_WHILE_OFFLINE"]]);
    await a2.app.dispose();
  });
});

describe("1.1: no stale analysis path (FIXTURE page)", () => {
  it("a cached analysis object alone never yields a signal; an effective mazaneh change triggers a re-evaluation; the pre-click gate recomputes", async () => {
    const dom = page();
    const sent: Request[] = [];
    const backend = new MemoryBackend();
    await new TypedStore(backend).write(KEYS.calibration, FIXTURE_CALIBRATION);
    const { app } = makeApp(dom, backend, sent);
    await app.init();
    await app.start();
    expect(app.state).toBe("COLLECTING");
    app.analysis = { computedAtUtcMs: 1, decision: { direction: "BUY", expectedNetLines: 30, expiresAtUtcMs: Number.MAX_SAFE_INTEGER, costLines: 12, safetyMarginLines: 4, rejectionsFa: [], autoTradeEligible: true, mode: "DRY_RUN_ONLY" } } as unknown as LiveAnalysis;
    expect(app.currentSignal()).toBeNull();
    const before = sent.filter((r) => r.type === "GET_ANALYSIS").length;
    await (app as unknown as { recordSample(s: MazanehSample): Promise<void> }).recordSample({ tsUtcMs: app.sched.now(), price: 52_700, kind: "DISPLAYED_INDICATIVE", selector: "#p", seq: 999 });
    await app.settleEvaluation();
    expect(sent.filter((r) => r.type === "GET_ANALYSIS").length).toBeGreaterThan(before);
    expect(app.lastDaryaChangeAtUtcMs).toBe(app.sched.now());
    const n = sent.length;
    const g = await app.freshEntryGate({ tradeId: "t", side: "BUY", volume: 1 });
    const after = sent.slice(n).map((r) => r.type);
    expect(after).toContain("GET_OUNCE");
    expect(after).toContain("GET_ANALYSIS");
    expect(g.failed).toContain("G9_NET_EDGE"); // no fresh signal from the (empty) fixture analysis
    await app.dispose();
  });
});
