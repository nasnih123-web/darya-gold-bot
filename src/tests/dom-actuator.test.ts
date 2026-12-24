// DomPageActuator (Phase 7) on FIXTURE HTML in jsdom: it clicks ONLY when every check passes, at most once
// per request, never the denylist. FIXTURE data only; no real page, no real account.
import { JSDOM } from "jsdom";
import { DomPageActuator, type DomActuatorDeps } from "../extension/content/dom-actuator";
import { fingerprintControl, type ControlCalibration } from "../extension/content/controls";
import { fingerprintTradeClose, type TradeCloseCalibration } from "../extension/content/open-trades";
import { INITIAL_MACHINE, type MachineDoc, type Position } from "../core/execution/doc";
import { DEFAULT_RISK_SETTINGS, type RiskSettings } from "../core/risk/profiles";
import { GATE_IDS, type GateId, type GateResult } from "../core/execution/gate";
import { FIXTURE_OPEN_TRADES_PAGE } from "./fixtures/open-trades-page";
import { evaluateLock, type LockStatus } from "../core/execution/operational-lock";

/** Unit tests inject an explicit lock status; production never does (build-level lock). */
const TEST_UNLOCKED: LockStatus = { unlocked: true, mode: "UNLOCKED_E2E_FIXTURE_ONLY", reasonsFa: [], record: null };

const URL_ = "https://daryagold.com/market/demo/mazaneh";

const okGate = (): GateResult => ({ ok: true, failed: [], checks: GATE_IDS.map((id) => ({ id, ok: true, detail: "OK" })) });
const failGate = (bad: GateId): GateResult => ({ ok: false, failed: [bad], checks: GATE_IDS.map((id) => ({ id, ok: id !== bad, detail: id === bad ? "FIXTURE fail" : "OK" })) });

const POS = (o: Partial<Position> = {}): Position =>
  ({
    tradeId: "t1", signalId: "s1", side: "BUY", volume: 1, entryReason: "FIXTURE", strategyVersion: "t", model: "t", dataQuality: [],
    entryDisplayedPrice: 52_696, entryPriceKind: "DISPLAYED_INDICATIVE", bid: null, ask: null,
    before: { atUtcMs: 1, totalBalance: 1, portfolioValue: 10_000_000, blockedAmount: 0, margin: 2_300_000 },
    marginPerVolume: 2_300_000, expectedBlockedIncrease: 2_300_000, takeProfitToman: 1, stopLossToman: 1, estimatedCostToman: 1,
    entryRequestedAtUtcMs: 1, entryActuation: null, confirmDeadlineUtcMs: null, openedAtUtcMs: null, afterOpen: null, close: null, contamination: [],
    ...o,
  }) as Position;

interface Rig {
  dom: JSDOM;
  doc: Document;
  act: DomPageActuator;
  machine: MachineDoc;
  settings: RiskSettings;
  controls: ControlCalibration;
  tradeClose: TradeCloseCalibration | null;
  gate: () => GateResult;
  lock: LockStatus | null;
  clicks: Record<string, number>;
  logs: string[];
  /** 1.3.1: another DaryaGold-bot build's panel on the page (observe-only), or null. */
  conflict: string | null;
}

function rig(html = FIXTURE_OPEN_TRADES_PAGE, url = URL_): Rig {
  const dom = new JSDOM(html, { url });
  const doc = dom.window.document;
  const clicks: Record<string, number> = {};
  for (const sel of [".btn-buy", ".btn-sell", ".pf-close", ".pf-inc", ".pf-dec", ".cancel-order", ".row-close", ".pf-row-close", ".nav-dd"]) {
    const el = doc.querySelector(sel);
    if (el) el.addEventListener("click", () => (clicks[sel] = (clicks[sel] ?? 0) + 1));
  }
  const fp = (f: "buyButton" | "sellButton" | "volumeInput" | "tpInput" | "slInput", s: string) => {
    const r = fingerprintControl(f, doc.querySelector(s)!, 1);
    if (!r.ok) throw new Error(`${f} ${r.status}`);
    return r.fp;
  };
  const tc = fingerprintTradeClose(doc, doc.querySelector(".row-close")!, 1);
  if (!tc.ok) throw new Error(tc.status);
  const r: Rig = {
    dom,
    doc,
    act: null as unknown as DomPageActuator,
    machine: { ...INITIAL_MACHINE, state: "ENTRY_PENDING", armedAtUtcMs: 1, position: POS() },
    settings: { ...DEFAULT_RISK_SETTINGS, ownerPermissionDeclared: true, marginIsPerUnitConfirmed: true },
    controls: { buyButton: fp("buyButton", ".btn-buy"), sellButton: fp("sellButton", ".btn-sell"), volumeInput: fp("volumeInput", "#vol"), tpInput: fp("tpInput", ".tp-in"), slInput: fp("slInput", ".sl-in") },
    tradeClose: tc.cal,
    gate: okGate,
    lock: TEST_UNLOCKED,
    clicks,
    logs: [],
    conflict: null,
  };
  const deps: DomActuatorDeps = {
    doc,
    win: dom.window as unknown as Window,
    now: () => 1,
    machine: () => r.machine,
    settings: () => r.settings,
    controls: () => r.controls,
    tradeClose: () => r.tradeClose,
    demoIndicator: () => undefined,
    freshEntryGate: () => r.gate(),
    pageTpSlLevels: () => ({ tp: 52_750, sl: 52_670 }),
    log: (_l, code, text) => r.logs.push(`${code}: ${text}`),
    lockStatus: () => (r.lock ?? evaluateLock({ record: null, e2eFixtureUnlock: false, nowUtcMs: 1 })),
    conflict: () => r.conflict,
  };
  r.act = new DomPageActuator(deps);
  return r;
}
const total = (r: Rig) => Object.values(r.clicks).reduce((a, b) => a + b, 0);
const ENTRY = { tradeId: "t1", side: "BUY" as const, volume: 1 };
const toClose = (r: Rig, o: Partial<Position> = {}) => {
  r.machine = { ...r.machine, state: "CLOSE_PENDING", position: POS({ entryActuation: "SENT", close: { reason: "MANUAL", requestedAtUtcMs: 2, attempts: 1, last: null, deadlineUtcMs: null, exitDisplayedPrice: null }, ...o }) };
};

describe("entry (1.2.1): «سریع» tab and «یک واحدی» portfolio re-read right before the click", () => {
  it("«اوردر» tab selected ⇒ NOT_SENT, no click", async () => {
    const r = rig();
    r.doc.querySelector(".t-quick")!.classList.remove("active");
    r.doc.querySelector(".t-order")!.classList.add("active");
    expect(await r.act.requestEntry(ENTRY)).toMatchObject({ status: "NOT_SENT" });
    expect(total(r)).toBe(0);
  });
  it("«نیم واحدی» or unknown portfolio type ⇒ NOT_SENT, no click", async () => {
    const r = rig();
    r.doc.querySelector(".pt-unit")!.classList.remove("active");
    r.doc.querySelector(".pt-half")!.classList.add("active");
    expect(await r.act.requestEntry(ENTRY)).toMatchObject({ status: "NOT_SENT" });
    const u = rig();
    u.doc.querySelector(".pt-unit")!.classList.remove("active");
    expect(await u.act.requestEntry(ENTRY)).toMatchObject({ status: "NOT_SENT" });
    expect(total(r) + total(u)).toBe(0);
  });
});

describe("entry: one click only when every check passes", () => {
  it("all checks pass ⇒ exactly one click on «خرید», SENT", async () => {
    const r = rig();
    expect(r.act.readiness()).toEqual([]);
    expect(r.act.canAct).toBe(true);
    expect(await r.act.requestEntry(ENTRY)).toMatchObject({ status: "SENT" });
    expect(r.clicks).toEqual({ ".btn-buy": 1 });
    expect(r.act.clicks).toBe(1);
  });
  it("SELL clicks «فروش» only", async () => {
    const r = rig();
    r.machine = { ...r.machine, position: POS({ side: "SELL" }) };
    expect(await r.act.requestEntry({ ...ENTRY, side: "SELL" })).toMatchObject({ status: "SENT" });
    expect(r.clicks).toEqual({ ".btn-sell": 1 });
  });
  it("a second request for the same trade is never clicked (UNKNOWN ⇒ engine escalates to recovery)", async () => {
    const r = rig();
    await r.act.requestEntry(ENTRY);
    expect(await r.act.requestEntry(ENTRY)).toMatchObject({ status: "UNKNOWN" });
    expect(total(r)).toBe(1);
  });

  const cases: Array<[string, (r: Rig) => void]> = [
    ["owner permission not declared", (r) => (r.settings = { ...r.settings, ownerPermissionDeclared: false })],
    ["close button not calibrated (cannot exit ⇒ cannot enter)", (r) => (r.tradeClose = null)],
    ["buy button not calibrated", (r) => (r.controls = { ...r.controls, buyButton: undefined } as unknown as ControlCalibration)],
    ["not explicitly armed", (r) => (r.machine = { ...r.machine, armedAtUtcMs: null })],
    ["emergency stop", (r) => (r.machine = { ...r.machine, emergencyStop: true })],
    ["machine not ENTRY_PENDING (ARMED_DEMO)", (r) => (r.machine = { ...r.machine, state: "ARMED_DEMO" })],
    ["machine not ENTRY_PENDING (DRY_RUN)", (r) => (r.machine = { ...r.machine, state: "DRY_RUN" })],
    ["other trade id", (r) => (r.machine = { ...r.machine, position: POS({ tradeId: "other" }) })],
    ["entry already actuated", (r) => (r.machine = { ...r.machine, position: POS({ entryActuation: "SENT" }) })],
    ["side mismatch vs persisted position", (r) => (r.machine = { ...r.machine, position: POS({ side: "SELL" }) })],
    ["volume mismatch vs persisted position", (r) => (r.machine = { ...r.machine, position: POS({ volume: 2 }) })],
    ["page volume ≠ request", (r) => ((r.doc.querySelector("#vol") as HTMLInputElement).value = "2")],
    ["page volume unreadable", (r) => ((r.doc.querySelector("#vol") as HTMLInputElement).value = "")],
    ["site demo heading missing", (r) => r.doc.querySelector(".crumb")!.remove()],
    ["buy button text changed", (r) => (r.doc.querySelector(".btn-buy")!.textContent = "خرید سریع")],
    ["buy button disabled", (r) => ((r.doc.querySelector(".btn-buy") as HTMLButtonElement).disabled = true)],
    ["stored buy selector now resolves to the portfolio «بستن»", (r) => (r.controls = { ...r.controls, buyButton: { selector: ".pf-close", tag: "BUTTON", text: "بستن", rowSelector: null, pickedAtUtcMs: 1 } })],
    ["fresh gate throws", (r) => (r.gate = () => { throw new Error("boom"); })],
    ["fresh gate with only 9 checks", (r) => (r.gate = () => ({ ok: true, failed: [], checks: okGate().checks.slice(1) }))],
    ...GATE_IDS.map((g): [string, (r: Rig) => void] => [`fresh gate fails ${g}`, (r) => (r.gate = () => failGate(g))]),
  ];
  for (const [name, breakIt] of cases) {
    it(`NOT_SENT and zero clicks when: ${name}`, async () => {
      const r = rig();
      breakIt(r);
      const res = await r.act.requestEntry(ENTRY);
      expect(res.status).toBe("NOT_SENT");
      expect(total(r)).toBe(0);
      expect(r.act.clicks).toBe(0);
    });
  }

  for (const url of ["https://www.daryagold.com/market/demo/mazaneh", "https://daryagold.com/market/mazaneh", "http://daryagold.com/market/demo/mazaneh", "https://daryagold.com:8443/market/demo/mazaneh", "https://daryagold.com.evil.test/market/demo/mazaneh"]) {
    it(`NOT_SENT and zero clicks on ${url}`, async () => {
      const r = rig(FIXTURE_OPEN_TRADES_PAGE, url);
      expect((await r.act.requestEntry(ENTRY)).status).toBe("NOT_SENT");
      expect(total(r)).toBe(0);
    });
  }

  it("randomised: any non-empty subset of broken conditions ⇒ never a click (200 FIXTURE trials)", async () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let i = 0; i < 200; i++) {
      const r = rig();
      const picked = cases.filter(() => rnd() < 0.2);
      if (picked.length === 0) picked.push(cases[Math.floor(rnd() * cases.length)]!);
      for (const [, b] of picked) b(r);
      await r.act.requestEntry(ENTRY);
      expect(total(r)).toBe(0);
    }
  });

  it("pageTpSlMode OFF (default): site TP/SL inputs untouched; PRICE_LEVELS: written and read back before the click", async () => {
    const r = rig();
    r.settings = { ...r.settings, pageTpSlMode: "OFF" };
    await r.act.requestEntry(ENTRY);
    expect((r.doc.querySelector(".tp-in") as HTMLInputElement).value).toBe("");
    const r2 = rig();
    r2.settings = { ...r2.settings, pageTpSlMode: "PRICE_LEVELS" };
    let atClick: string[] = [];
    r2.doc.querySelector(".btn-buy")!.addEventListener("click", () => (atClick = [(r2.doc.querySelector(".tp-in") as HTMLInputElement).value, (r2.doc.querySelector(".sl-in") as HTMLInputElement).value]));
    expect((await r2.act.requestEntry(ENTRY)).status).toBe("SENT");
    expect(atClick).toEqual(["52750", "52670"]);
  });
  it("PRICE_LEVELS without calibrated TP/SL inputs ⇒ not ready, no click", async () => {
    const r = rig();
    r.settings = { ...r.settings, pageTpSlMode: "PRICE_LEVELS" };
    r.controls = { ...r.controls, tpInput: undefined } as unknown as ControlCalibration;
    expect(r.act.canAct).toBe(false);
    expect((await r.act.requestEntry(ENTRY)).status).toBe("NOT_SENT");
    expect(total(r)).toBe(0);
  });
});

describe("close: one click on the calibrated button in the row of THIS position", () => {
  it("CLOSE_PENDING for this trade ⇒ exactly one click on the row «بستن»; the portfolio «بستن» is never touched", async () => {
    const r = rig();
    toClose(r);
    expect(await r.act.requestClose(ENTRY)).toMatchObject({ status: "SENT" });
    expect(r.clicks).toEqual({ ".row-close": 1 });
  });
  it("emergency stop does not block a controlled close (§21)", async () => {
    const r = rig();
    toClose(r);
    r.machine = { ...r.machine, emergencyStop: true, armedAtUtcMs: null };
    expect((await r.act.requestClose(ENTRY)).status).toBe("SENT");
  });
  it("one click per close attempt: a repeat of the same attempt is UNKNOWN and not clicked; a controlled retry (attempt 2) may click once more", async () => {
    const r = rig();
    toClose(r);
    await r.act.requestClose(ENTRY);
    expect((await r.act.requestClose(ENTRY)).status).toBe("UNKNOWN");
    expect(r.clicks[".row-close"]).toBe(1);
    toClose(r, { close: { reason: "MANUAL", requestedAtUtcMs: 2, attempts: 2, last: null, deadlineUtcMs: null, exitDisplayedPrice: null } });
    expect((await r.act.requestClose(ENTRY)).status).toBe("SENT");
    expect(r.clicks[".row-close"]).toBe(2);
  });
  const closeCases: Array<[string, (r: Rig) => void]> = [
    ["not CLOSE_PENDING (OPEN)", (r) => (r.machine = { ...r.machine, state: "OPEN" })],
    ["other trade id", (r) => (r.machine = { ...r.machine, position: { ...(r.machine.position as Position), tradeId: "x" } })],
    ["close not calibrated", (r) => (r.tradeClose = null)],
    ["owner permission not declared", (r) => (r.settings = { ...r.settings, ownerPermissionDeclared: false })],
    ["open-trades tab not selected", (r) => r.doc.querySelector(".t-open")!.setAttribute("aria-selected", "false")],
    ["row side differs", (r) => (r.doc.querySelector(".open-trade td")!.textContent = "فروش")],
    ["row volume differs", (r) => (r.doc.querySelectorAll(".open-trade td")[1]!.textContent = "۲")],
    ["two identical rows", (r) => { const row = r.doc.querySelector(".open-trade")!; row.parentElement!.appendChild(row.cloneNode(true)); }],
    ["row button became «لغو سفارش»", (r) => (r.doc.querySelector(".row-close")!.textContent = "لغو سفارش")],
    ["row removed", (r) => r.doc.querySelector(".open-trade")!.remove()],
    ["site demo heading missing", (r) => r.doc.querySelector(".crumb")!.remove()],
  ];
  for (const [name, breakIt] of closeCases) {
    it(`NOT_SENT and zero clicks when: ${name}`, async () => {
      const r = rig();
      toClose(r);
      breakIt(r);
      expect((await r.act.requestClose(ENTRY)).status).toBe("NOT_SENT");
      expect(total(r)).toBe(0);
    });
  }
  it("a failed identification logs every candidate row and its rejection reason (§14)", async () => {
    const r = rig();
    toClose(r);
    r.doc.querySelector(".open-trade td")!.textContent = "فروش";
    await r.act.requestClose(ENTRY);
    expect(r.logs.some((l) => l.startsWith("ACTUATE_CLOSE_REFUSED") && l.includes("ردیفی با همین جهت و حجم پیدا نشد"))).toBe(true);
  });
});

describe("1.1 build-level operational lock (USER_DECLARED is not permission)", () => {
  it("no permission record ⇒ readiness blocked, no click even with the declaration ticked and every gate green", async () => {
    const r = rig();
    r.lock = null; // evaluateLock({record:null}) ⇒ LOCKED
    expect(r.settings.ownerPermissionDeclared).toBe(true);
    expect(r.act.canAct).toBe(false);
    expect(r.act.readiness()[0]).toMatch(/قفل ساخت/);
    expect(await r.act.requestEntry(ENTRY)).toMatchObject({ status: "NOT_SENT" });
    toClose(r);
    expect(await r.act.requestClose({ tradeId: "t1", side: "BUY", volume: 1 })).toMatchObject({ status: "NOT_SENT" });
    expect(total(r)).toBe(0);
    expect(r.act.clicks).toBe(0);
  });
  it("without an injected status the actuator uses THIS build's compiled lock — locked under vitest (no defines)", async () => {
    const dom = new JSDOM(FIXTURE_OPEN_TRADES_PAGE, { url: URL_ });
    const base = rig();
    const act = new DomPageActuator({
      doc: dom.window.document, win: dom.window as unknown as Window, now: () => 1, machine: () => base.machine, settings: () => base.settings,
      controls: () => base.controls, tradeClose: () => base.tradeClose, demoIndicator: () => undefined, freshEntryGate: () => okGate(), pageTpSlLevels: () => null, log: () => undefined,
    });
    expect(act.lock().unlocked).toBe(false);
    expect(act.lock().mode).toBe("LOCKED");
    expect(await act.requestEntry(ENTRY)).toMatchObject({ status: "NOT_SENT" });
    expect(act.clicks).toBe(0);
  });
  it("an INVALID permission record keeps the lock closed", () => {
    const s = evaluateLock({ record: { schema: "dg-written-permission/1", issuer: "x" }, e2eFixtureUnlock: false, nowUtcMs: Date.UTC(2026, 11, 23) });
    expect(s.unlocked).toBe(false);
    expect(s.reasonsFa[0]).toMatch(/نامعتبر/);
  });
});

describe("1.3.1: another DaryaGold-bot build on the page ⇒ observe-only (no clicks)", () => {
  it("entry: readiness blocked, canAct false, NOT_SENT, zero clicks; clears when the other panel is gone", async () => {
    const r = rig();
    r.conflict = "1 پنل دیگر (نسخهٔ 1.2.1)";
    expect(r.act.readiness().join(" ")).toContain("حالت فقط‌مشاهده");
    expect(r.act.canAct).toBe(false);
    expect(await r.act.requestEntry(ENTRY)).toMatchObject({ status: "NOT_SENT" });
    expect(total(r)).toBe(0);
    r.conflict = null;
    expect(r.act.readiness()).toEqual([]);
    expect(await r.act.requestEntry(ENTRY)).toMatchObject({ status: "SENT" });
    expect(total(r)).toBe(1);
  });
  it("a conflict appearing after the first checks is caught by the last look before the click", async () => {
    const r = rig();
    r.gate = () => {
      r.conflict = "appeared mid-request";
      return okGate();
    };
    expect(await r.act.requestEntry(ENTRY)).toMatchObject({ status: "NOT_SENT" });
    expect(total(r)).toBe(0);
  });
  it("close: NOT_SENT and zero clicks while another build is active", async () => {
    const r = rig();
    toClose(r);
    r.conflict = "x";
    expect(await r.act.requestClose({ tradeId: "t1", side: "BUY", volume: 1 })).toMatchObject({ status: "NOT_SENT" });
    expect(total(r)).toBe(0);
  });
});
