// 1.3 TRADE COPIER — follower fill-verify-click and close-row matching on FIXTURE HTML in jsdom (not the real page).
import { JSDOM } from "jsdom";
import { DomPageActuator, type DomActuatorDeps } from "../extension/content/dom-actuator";
import { fingerprintControl, type ControlCalibration } from "../extension/content/controls";
import { fingerprintTradeClose, readOpenTradeRows, type TradeCloseCalibration } from "../extension/content/open-trades";
import { INITIAL_MACHINE } from "../core/execution/doc";
import { DEFAULT_RISK_SETTINGS } from "../core/risk/profiles";
import { GATE_IDS } from "../core/execution/gate";
import { FIXTURE_OPEN_TRADES_PAGE } from "./fixtures/open-trades-page";
import type { CopierLockStatus } from "../core/copier/copier-lock";

const URL_ = "https://daryagold.com/market/demo/mazaneh";
const UNLOCKED: CopierLockStatus = { market: "DEMO", unlocked: true, reasonsFa: [] };
const LOCKED: CopierLockStatus = { market: "DEMO", unlocked: false, reasonsFa: ["قفل کپی (TEST)"] };

interface Rig {
  doc: Document;
  win: Window;
  act: DomPageActuator;
  clicks: Record<string, number>;
  orders: Array<{ side: string; vol: string; tp: string; sl: string }>;
  lock: CopierLockStatus;
  tpSlOk: boolean;
  idle: boolean;
  controls: ControlCalibration;
  tradeClose: TradeCloseCalibration | null;
  logs: string[];
  /** 1.3.1: another DaryaGold-bot build's panel on the page (observe-only), or null. */
  conflict: string | null;
}

function rig(html = FIXTURE_OPEN_TRADES_PAGE): Rig {
  const dom = new JSDOM(html, { url: URL_ });
  const doc = dom.window.document;
  const clicks: Record<string, number> = {};
  const orders: Rig["orders"] = [];
  for (const sel of [".btn-buy", ".btn-sell", ".pf-close", ".pf-inc", ".pf-dec", ".cancel-order", ".row-close", ".pf-row-close", ".row-edit"]) {
    for (const el of Array.from(doc.querySelectorAll(sel))) el.addEventListener("click", () => (clicks[sel] = (clicks[sel] ?? 0) + 1));
  }
  for (const [sel, side] of [[".btn-buy", "BUY"], [".btn-sell", "SELL"]] as const) {
    doc.querySelector(sel)!.addEventListener("click", () => orders.push({ side, vol: (doc.querySelector("#vol") as HTMLInputElement).value, tp: (doc.querySelector(".tp-in") as HTMLInputElement).value, sl: (doc.querySelector(".sl-in") as HTMLInputElement).value }));
  }
  const fp = (f: "buyButton" | "sellButton" | "volumeInput" | "tpInput" | "slInput", s: string) => {
    const r = fingerprintControl(f, doc.querySelector(s)!, 1);
    if (!r.ok) throw new Error(`${f} ${r.status}`);
    return r.fp;
  };
  const tc = fingerprintTradeClose(doc, doc.querySelector(".row-close")!, 1);
  if (!tc.ok) throw new Error(tc.status);
  const r: Rig = {
    doc,
    win: dom.window as unknown as Window,
    act: null as unknown as DomPageActuator,
    clicks,
    orders,
    lock: UNLOCKED,
    tpSlOk: true,
    idle: true,
    controls: { buyButton: fp("buyButton", ".btn-buy"), sellButton: fp("sellButton", ".btn-sell"), volumeInput: fp("volumeInput", "#vol"), tpInput: fp("tpInput", ".tp-in"), slInput: fp("slInput", ".sl-in") },
    tradeClose: tc.cal,
    logs: [],
    conflict: null,
  };
  const deps: DomActuatorDeps = {
    doc,
    win: r.win,
    now: () => 1,
    machine: () => INITIAL_MACHINE,
    settings: () => DEFAULT_RISK_SETTINGS,
    controls: () => r.controls,
    tradeClose: () => r.tradeClose,
    demoIndicator: () => undefined,
    freshEntryGate: () => ({ ok: false, failed: [], checks: GATE_IDS.map((id) => ({ id, ok: false, detail: "n/a" })) }),
    pageTpSlLevels: () => null,
    log: (_l, code, text) => r.logs.push(`${code}: ${text}`),
    lockStatus: () => ({ unlocked: false, mode: "LOCKED", reasonsFa: ["latency bot locked (TEST)"], record: null }),
    copierLock: () => r.lock,
    copierTpSlConfirmed: () => r.tpSlOk,
    strategyIdle: () => r.idle,
    conflict: () => r.conflict,
  };
  r.act = new DomPageActuator(deps);
  return r;
}
const total = (r: Rig) => Object.values(r.clicks).reduce((a, b) => a + b, 0);
let t = 1000;
const clock = () => (t += 1.5);
const OPEN = { copyId: "L-1", side: "SELL" as const, volume: 3, tp: 52_600, sl: 52_800 };

describe("readOpenTradeRows (read-only facts)", () => {
  it("reads side, units, entry price, time and TP/SL ('-' ⇒ null)", () => {
    const r = rig();
    expect(readOpenTradeRows(r.doc)).toEqual({ readable: true, problemFa: null, rows: [{ side: "BUY", volume: 1, price: 52_699, timeText: "۰۴:۱۰", tp: null, sl: null }] });
  });
  it("unreadable when the «معاملات باز» tab is not the selected one", () => {
    const dom = new JSDOM(FIXTURE_OPEN_TRADES_PAGE.replace('t-orders" aria-selected="false"', 't-orders" aria-selected="true"').replace('t-open" aria-selected="true"', 't-open" aria-selected="false"'), { url: URL_ });
    expect(readOpenTradeRows(dom.window.document).readable).toBe(false);
  });
  it("unreadable when a TP cell is not a number or '-'", () => {
    const r = rig(FIXTURE_OPEN_TRADES_PAGE.replace("<td>-</td><td>-</td><td><button class=\"row-edit\">", "<td>؟</td><td>-</td><td><button class=\"row-edit\">"));
    expect(readOpenTradeRows(r.doc).readable).toBe(false);
  });
});

describe("follower OPEN: type units, fill TP/SL, verify, ONE click", () => {
  it("writes the leader's exact units / TP / SL and clicks «فروش» exactly once", async () => {
    const r = rig();
    const res = await r.act.requestCopyOpen(OPEN, clock);
    expect(res.status).toBe("SENT");
    expect(res.clickMs).toBeGreaterThan(1000);
    expect(r.orders).toEqual([{ side: "SELL", vol: "3", tp: "52600", sl: "52800" }]);
    expect(total(r)).toBe(1);
  });
  it("clears stale TP/SL when the leader has none, and verifies they are empty", async () => {
    const r = rig();
    (r.doc.querySelector(".tp-in") as HTMLInputElement).setAttribute("value", "99");
    const res = await r.act.requestCopyOpen({ ...OPEN, tp: null, sl: null }, clock);
    expect(res.status).toBe("SENT");
    expect(r.orders[0]).toMatchObject({ tp: "", sl: "" });
  });
  it("never clicks twice for the same copy id (no retry)", async () => {
    const r = rig();
    await r.act.requestCopyOpen(OPEN, clock);
    const again = await r.act.requestCopyOpen(OPEN, clock);
    expect(again.status).toBe("UNKNOWN");
    expect(total(r)).toBe(1);
  });
  it("refuses (nothing clicked) when the copier build lock is closed", async () => {
    const r = rig();
    r.lock = LOCKED;
    expect((await r.act.requestCopyOpen(OPEN, clock)).status).toBe("NOT_SENT");
    expect(total(r)).toBe(0);
    expect(r.act.copierReadiness()).toContain("قفل کپی (TEST)");
  });
  it("refuses TP/SL copy until the owner confirmed what the order inputs mean", async () => {
    const r = rig();
    r.tpSlOk = false;
    expect((await r.act.requestCopyOpen(OPEN, clock)).status).toBe("NOT_SENT");
    expect(total(r)).toBe(0);
    expect((await r.act.requestCopyOpen({ ...OPEN, copyId: "L-2", tp: null, sl: null }, clock)).status).toBe("SENT");
  });
  it("refuses when the latency bot is active on the same page", async () => {
    const r = rig();
    r.idle = false;
    expect((await r.act.requestCopyOpen(OPEN, clock)).status).toBe("NOT_SENT");
    expect(total(r)).toBe(0);
  });
  it("refuses on «اوردر» tab or «نیم واحدی» portfolio type", async () => {
    const a = rig(FIXTURE_OPEN_TRADES_PAGE.replace('t-quick active">سریع', 't-quick">سریع').replace('t-order">اوردر', 't-order active">اوردر'));
    expect((await a.act.requestCopyOpen(OPEN, clock)).status).toBe("NOT_SENT");
    const b = rig(FIXTURE_OPEN_TRADES_PAGE.replace('pt-unit active">', 'pt-unit">').replace('pt-half">', 'pt-half active">'));
    expect((await b.act.requestCopyOpen(OPEN, clock)).status).toBe("NOT_SENT");
    expect(total(a) + total(b)).toBe(0);
  });
  it("refuses when the site rewrites the typed units (stepper clamps to 1): read-back mismatch, no click", async () => {
    const r = rig();
    const vol = r.doc.querySelector("#vol") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(vol) as object, "value")!.set!;
    vol.addEventListener("input", () => setter.call(vol, "1"));
    const res = await r.act.requestCopyOpen(OPEN, clock);
    expect(res.status).toBe("NOT_SENT");
    expect(res.detail).toMatch(/بازخوانی/);
    expect(total(r)).toBe(0);
  });
  it("refuses a read-only stepper input (typing impossible) and non-integer units", async () => {
    const r = rig(FIXTURE_OPEN_TRADES_PAGE.replace('<input id="vol" value="۱">', '<input id="vol" value="۱" readonly>'));
    expect((await r.act.requestCopyOpen(OPEN, clock)).status).toBe("NOT_SENT");
    expect((await r.act.requestCopyOpen({ ...OPEN, copyId: "x", volume: 1.5 }, clock)).status).toBe("NOT_SENT");
    expect(total(r)).toBe(0);
  });
  it("refuses outside the exact demo URL", async () => {
    const dom = new JSDOM(FIXTURE_OPEN_TRADES_PAGE, { url: "https://daryagold.com/market/demo/mazaneh2" });
    const r = rig();
    const deps = (r.act as unknown as { d: DomActuatorDeps }).d;
    const other = new DomPageActuator({ ...deps, doc: dom.window.document, win: dom.window as unknown as Window });
    expect((await other.requestCopyOpen(OPEN, clock)).status).toBe("NOT_SENT");
  });
  it("copier readiness lists missing TP/SL input calibration", () => {
    const r = rig();
    r.controls = { ...r.controls, tpInput: undefined as never };
    delete (r.controls as Record<string, unknown>)["tpInput"];
    expect(r.act.copierReadiness().join()).toMatch(/حد سود/);
  });
});

describe("follower CLOSE: the follower's own row only, ONE click", () => {
  it("clicks «بستن معامله» in the row with the same side, units and entry price — once", async () => {
    const r = rig();
    const res = await r.act.requestCopyClose({ copyId: "L-1", side: "BUY", volume: 1, entryPrice: 52_699 }, clock);
    expect(res.status).toBe("SENT");
    expect(r.clicks[".row-close"]).toBe(1);
    expect((await r.act.requestCopyClose({ copyId: "L-1", side: "BUY", volume: 1, entryPrice: 52_699 }, clock)).status).toBe("UNKNOWN");
    expect(total(r)).toBe(1);
  });
  it("refuses a different entry price / side / units (never closes another trade)", async () => {
    const r = rig();
    for (const w of [{ entryPrice: 52_700 }, { side: "SELL" as const }, { volume: 2 }]) expect((await r.act.requestCopyClose({ copyId: `c${JSON.stringify(w)}`, side: "BUY", volume: 1, entryPrice: 52_699, ...w }, clock)).status).toBe("NOT_SENT");
    expect(total(r)).toBe(0);
  });
  it("identical twins (same side, units, entry price): exactly one click on the first", async () => {
    const row = /<tr class="open-trade">[\s\S]*?<\/tr>/.exec(FIXTURE_OPEN_TRADES_PAGE)![0];
    const r = rig(FIXTURE_OPEN_TRADES_PAGE.replace(row, row + row));
    expect((await r.act.requestCopyClose({ copyId: "L-1", side: "BUY", volume: 1, entryPrice: 52_699 }, clock)).status).toBe("SENT");
    expect(r.clicks[".row-close"]).toBe(1);
  });
  it("never the portfolio «بستن», ویرایش or لغو سفارش", async () => {
    const r = rig();
    await r.act.requestCopyClose({ copyId: "L-1", side: "BUY", volume: 1, entryPrice: 52_699 }, clock);
    expect(r.clicks[".pf-close"] ?? 0).toBe(0);
    expect(r.clicks[".pf-row-close"] ?? 0).toBe(0);
    expect(r.clicks[".row-edit"] ?? 0).toBe(0);
    expect(r.clicks[".cancel-order"] ?? 0).toBe(0);
  });
});

describe("1.3.1: another DaryaGold-bot build on the page ⇒ the follower is observe-only", () => {
  it("copy OPEN and copy CLOSE refused (nothing written, nothing clicked); readiness names the conflict", async () => {
    const r = rig();
    r.conflict = "1 پنل دیگر (نسخهٔ 1.3.0 یا قدیمی‌تر)";
    expect(r.act.copierReadiness().join(" ")).toContain("حالت فقط‌مشاهده");
    expect((await r.act.requestCopyOpen({ ...OPEN, copyId: "C-1" }, clock)).status).toBe("NOT_SENT");
    expect((await r.act.requestCopyClose({ copyId: "C-2", side: "BUY", volume: 1, entryPrice: 52_699 }, clock)).status).toBe("NOT_SENT");
    expect(total(r)).toBe(0);
    expect(r.orders).toEqual([]);
    r.conflict = null;
    expect((await r.act.requestCopyOpen({ ...OPEN, copyId: "C-3" }, clock)).status).toBe("SENT");
    expect(total(r)).toBe(1);
  });
});
