// Phase 6: trade state machine against a FIXTURE account model and a FIXTURE actuator double.
// No DOM, no click: the fixture actuator only edits plain numbers.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { DocStore } from "../core/execution/doc-store";
import { RiskBook } from "../core/risk/book";
import { TradeEngine, ARM_ACK_TEXT, type LogFn } from "../core/execution/engine";
import { NoopActuator, type PageActuator } from "../core/execution/actuator";
import { MemoryExecRepo, MemoryExecStore, MessageExecRepo, type ExecRepo } from "../storage/exec-repo";
import { HistoryDb } from "../storage/history-db";
import { createHandler } from "../extension/background/handler";
import { MemoryBackend, TypedStore } from "../storage/kv";
import type { EntrySignal } from "../core/execution/gate";
import type { Request } from "../extension/messages";
import { FixtureAccount, FixtureActuator } from "./fixtures/fixture-actuator";

const T0 = Date.UTC(2026, 11, 23, 7, 0, 0); // 10:30 Tehran

class Clock {
  t = T0;
  now = () => this.t;
  adv(ms: number) {
    this.t += ms;
  }
}

interface Rig {
  clock: Clock;
  acc: FixtureAccount;
  act: FixtureActuator;
  store: DocStore;
  risk: RiskBook;
  eng: TradeEngine;
  repo: ExecRepo;
  logs: { level: string; code: string; text: string }[];
}

async function rig(opts: { repo?: ExecRepo; clock?: Clock; acc?: FixtureAccount; actuator?: PageActuator; confirm?: boolean } = {}): Promise<Rig> {
  const clock = opts.clock ?? new Clock();
  const acc = opts.acc ?? new FixtureAccount(clock.now);
  const act = new FixtureActuator(acc);
  const repo = opts.repo ?? new MemoryExecRepo();
  const logs: Rig["logs"] = [];
  const log: LogFn = (level, code, text) => logs.push({ level, code, text });
  const store = new DocStore(repo, clock.now);
  await store.load(null);
  const risk = new RiskBook(store, clock.now, log);
  const eng = new TradeEngine({ store, risk, actuator: opts.actuator ?? act, now: clock.now, log, provenance: "FIXTURE_TEST_DATA", confirmTimeoutMs: 10_000, closeConfirmTimeoutMs: 10_000 });
  await eng.restore();
  if (opts.confirm !== false && !store.doc.settings.marginIsPerUnitConfirmed) await risk.updateSettings({ marginIsPerUnitConfirmed: true }, "test");
  return { clock, acc, act, store, risk, eng, repo, logs };
}

let sigN = 0;
const signal = (clock: Clock, dir: "BUY" | "SELL" = "BUY", netLines = 20): EntrySignal => ({ id: `s${++sigN}`, direction: dir, expectedNetLines: netLines, expiresAtUtcMs: clock.t + 30_000, reason: "FIXTURE lag signal", autoTradeEligible: true });

async function armed(r: Rig) {
  expect(await r.eng.startMonitoring()).toBe(true);
  expect(await r.eng.startDryRun()).toBe(true);
  expect(await r.eng.arm(ARM_ACK_TEXT)).toBe(true);
  await r.eng.onSnapshot(r.acc.snap(), null);
  expect(r.eng.state).toBe("ARMED_DEMO");
}

async function openPosition(r: Rig) {
  await armed(r);
  await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
  expect(r.eng.state).toBe("OPEN_PENDING_CONFIRMATION");
  r.clock.adv(1000);
  await r.eng.onSnapshot(r.acc.snap(), null);
  expect(r.eng.state).toBe("OPEN");
}

describe("happy path (FIXTURE): entry confirmed by blocked increase, exit by blocked = 0", () => {
  it("write-ahead, OPEN, TP close, actual PnL from portfolio delta, §17 record, back to DRY_RUN (default afterClose)", async () => {
    const r = await rig();
    await armed(r);
    let atCall: { state: string; reserved: number; pos: boolean } | null = null;
    r.act.onCall = () => (atCall = { state: r.store.doc.machine.state, reserved: r.store.doc.ledger.demoExecutions, pos: r.store.doc.machine.position !== null });
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    expect(atCall).toEqual({ state: "ENTRY_PENDING", reserved: 1, pos: true }); // persisted BEFORE actuation
    expect(r.act.entries).toEqual([expect.objectContaining({ side: "BUY", volume: 2 })]);
    expect(r.eng.state).toBe("OPEN_PENDING_CONFIRMATION");
    r.clock.adv(800);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("OPEN");
    expect(r.store.doc.machine.position?.afterOpen?.blockedAmount).toBe(4_600_000);
    // price +40 lines: theoretical net = (40 − 12) × 23,000 × 2 = 1,288,000 ≥ TP 1,000,000
    r.act.closePnl = 1_200_000;
    r.acc.price = 52_740;
    r.acc.lastPriceAt = r.clock.t;
    r.clock.adv(60_000);
    r.acc.lastPriceAt = r.clock.t;
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.act.closes).toHaveLength(1);
    expect(r.eng.state).toBe("CLOSED_PENDING_CONFIRMATION");
    r.clock.adv(500);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("DRY_RUN"); // safer default: no further automatic entry until the user arms again
    expect(r.store.doc.machine.armedAtUtcMs).toBeNull();
    const [t] = await r.repo.listTrades();
    expect(t).toMatchObject({
      side: "BUY",
      volume: 2,
      entryDisplayedPrice: 52_700,
      entryPriceKind: "DISPLAYED_INDICATIVE",
      exitDisplayedPrice: 52_740,
      portfolioBefore: 100_000_000,
      portfolioAfter: 101_200_000,
      blockedBefore: 0,
      blockedAfterEntry: 4_600_000,
      actualPnlToman: 1_200_000,
      theoreticalGrossToman: 1_840_000,
      theoreticalNetToman: 1_288_000,
      exitReason: "TAKE_PROFIT",
      pageConfirmation: "OPEN_AND_CLOSE_CONFIRMED",
      actualPnlContaminated: false,
      takeProfitToman: 1_000_000,
      stopLossToman: 600_000,
      estimatedSpreadCostToman: 552_000,
      detectedActualCostToman: 640_000,
    });
    expect(t!.durationMs).toBe(60_500);
    expect(r.store.doc.ledger.realizedActualPnlToman).toBe(1_200_000);
    expect(r.store.doc.ledger.demoExecutions).toBe(1);
    expect(r.store.doc.ledger.lastExitAtUtcMs).toBe(r.clock.t);
  });

  it("afterClose = STAY_ARMED (explicit user setting): back to ARMED_DEMO after the page confirms the close", async () => {
    const r = await rig();
    expect((await r.risk.updateSettings({ afterClose: "STAY_ARMED" }, "test")).ok).toBe(true);
    await openPosition(r);
    await r.eng.requestClose("MANUAL", r.acc.snap(), "USER");
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("ARMED_DEMO");
    expect(r.store.doc.machine.armedAtUtcMs).not.toBeNull();
  });

  it("cooldown blocks the next entry after a close", async () => {
    const r = await rig();
    expect((await r.risk.updateSettings({ afterClose: "STAY_ARMED" }, "test")).ok).toBe(true);
    await openPosition(r);
    await r.eng.requestClose("MANUAL", r.acc.snap(), "USER");
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("ARMED_DEMO");
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    expect(r.act.entries).toHaveLength(1);
    expect(r.eng.lastGate?.failed).toContain("G10_RISK");
  });
});

describe("entry not confirmed by the page (phantom)", () => {
  it("portfolio change + enabled close button do NOT count; after the deadline: dropped, counter restored, locked, persisted", async () => {
    const r = await rig();
    await armed(r);
    r.act.entryMode = "NO_EFFECT";
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    expect(r.acc.closeButtonEnabled).toBe(true);
    r.clock.adv(5_000);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("OPEN_PENDING_CONFIRMATION"); // still waiting, not OPEN
    r.clock.adv(6_000);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("HALTED");
    const m = r.store.doc.machine;
    expect(m.position).toBeNull();
    expect(m.openCheckLock).toMatchObject({ blockedBefore: 0, blockedSeen: 0, portfolioBefore: 100_000_000, portfolioSeen: 99_990_000 });
    expect(m.latched).toContain("ENTRY_NOT_CONFIRMED");
    expect(r.store.doc.ledger.demoExecutions).toBe(0);
    const [t] = await r.repo.listTrades();
    expect(t).toMatchObject({ pageConfirmation: "NOT_OPENED", actualPnlToman: null, blockedAfterEntry: 0 });
    expect(r.logs.find((l) => l.code === "ENTRY_NOT_CONFIRMED")?.text).toMatch(/مسدود پیش 0 → اکنون 0/);
    // survives a refresh: a new engine over the same storage is still locked
    const r2 = await rig({ repo: r.repo, clock: r.clock, acc: r.acc });
    expect(r2.eng.state).toBe("HALTED");
    expect(r2.store.doc.machine.openCheckLock).not.toBeNull();
    expect(await r2.eng.startMonitoring()).toBe(false);
    // only the explicit re-check clears it
    expect(await r2.eng.recheck(r.acc.snap(), "USER")).toMatch(/موقعیتی باز نیست/);
    expect(r2.store.doc.machine.openCheckLock).toBeNull();
    expect(r2.store.doc.machine.latched).not.toContain("ENTRY_NOT_CONFIRMED");
    expect(await r2.eng.startMonitoring()).toBe(true);
  });

  it("late opening found by «بررسی دوبارهٔ بازشدن از روی صفحه» → OPEN and the counter is reserved again", async () => {
    const r = await rig();
    await armed(r);
    r.act.entryMode = "OPENS_LATE";
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    r.clock.adv(11_000);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("HALTED");
    expect(r.store.doc.ledger.demoExecutions).toBe(0);
    r.acc.blockedAmount = 4_600_000;
    await r.eng.recheck(r.acc.snap(), "USER");
    expect(r.eng.state).toBe("OPEN");
    expect(r.store.doc.ledger.demoExecutions).toBe(1);
    expect(r.store.doc.machine.position?.contamination).toContain("LATE_CONFIRMATION");
  });

  it("blocked increase not matching volume × margin ⇒ RECOVERY_REQUIRED + FINANCIAL_MISMATCH; no new entry", async () => {
    const r = await rig();
    await armed(r);
    r.act.entryMode = "OPENS_WRONG";
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("RECOVERY_REQUIRED");
    expect(r.store.doc.machine.latched).toEqual(expect.arrayContaining(["POSITION_UNKNOWN", "FINANCIAL_MISMATCH"]));
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    expect(r.act.entries).toHaveLength(1);
    expect(r.eng.lastHaltCauses).toEqual(expect.arrayContaining(["POSITION_UNKNOWN", "FINANCIAL_MISMATCH"]));
  });

  it("page unreadable at the deadline ⇒ RECOVERY_REQUIRED (never assumed flat)", async () => {
    const r = await rig();
    await armed(r);
    r.act.entryMode = "OPENS_LATE";
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    r.acc.blockedAmount = null;
    r.clock.adv(11_000);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("RECOVERY_REQUIRED");
    expect(r.store.doc.ledger.demoExecutions).toBe(1);
  });
});

describe("actuator outcomes", () => {
  it("NoopActuator (safe fallback): ENTRY_PENDING → ARMED_DEMO, counter net 0, page untouched", async () => {
    const clock = new Clock();
    const acc = new FixtureAccount(clock.now);
    const r = await rig({ clock, acc, actuator: new NoopActuator() });
    await armed(r);
    const before = JSON.stringify(acc.snap());
    await r.eng.onSnapshot(acc.snap(), signal(clock));
    expect(r.eng.state).toBe("ARMED_DEMO");
    expect(r.store.doc.ledger.demoExecutions).toBe(0);
    expect(r.store.doc.machine.position).toBeNull();
    expect(JSON.stringify(acc.snap())).toBe(before);
    expect(r.logs.some((l) => l.text.includes("اجراکنندهٔ کلیک وصل نیست"))).toBe(true);
    expect(r.eng.actuatorCanAct).toBe(false);
  });

  it("same signal is never tried twice", async () => {
    const r = await rig({ actuator: new NoopActuator() });
    await armed(r);
    const s = signal(r.clock);
    await r.eng.onSnapshot(r.acc.snap(), s);
    await r.eng.onSnapshot(r.acc.snap(), s);
    expect(r.logs.filter((l) => l.code === "ENTRY_NOT_SENT")).toHaveLength(1);
  });

  it("UNKNOWN or a throwing actuator ⇒ UNKNOWN → RECOVERY_REQUIRED; re-check flat ⇒ HALTED, counter released, NOT_OPENED recorded", async () => {
    for (const mode of ["UNKNOWN", "THROWS"] as const) {
      const r = await rig();
      await armed(r);
      r.act.entryMode = mode;
      await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
      expect(r.eng.state).toBe("UNKNOWN");
      await r.eng.onSnapshot(r.acc.snap(), null);
      expect(r.eng.state).toBe("RECOVERY_REQUIRED");
      await r.eng.recheck(r.acc.snap(), "USER");
      expect(r.eng.state).toBe("HALTED");
      expect(r.store.doc.ledger.demoExecutions).toBe(0);
      expect((await r.repo.listTrades())[0]?.pageConfirmation).toBe("NOT_OPENED");
    }
  });

  it("storage failure before actuation ⇒ nothing is actuated", async () => {
    const store = new MemoryExecStore();
    const r = await rig({ repo: new MemoryExecRepo(store) });
    await armed(r);
    store.failWrites = true;
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    expect(r.act.entries).toHaveLength(0);
    expect(r.eng.state).toBe("ARMED_DEMO");
    expect(r.eng.storageError).toBe(true);
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    expect(r.eng.lastHaltCauses).toContain("STORAGE_ERROR");
    expect(r.eng.lastGate?.failed).toContain("G6_POSITION_KNOWN");
  });
});

describe("close confirmation", () => {
  it("partial blocked decrease is NOT a close: CLOSE_PENDING + EXIT_NOT_CONFIRMED; retry refused", async () => {
    const r = await rig();
    await openPosition(r);
    r.act.closeMode = "PARTIAL";
    await r.eng.requestClose("MANUAL", r.acc.snap(), "USER");
    expect(r.eng.state).toBe("CLOSED_PENDING_CONFIRMATION");
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("CLOSED_PENDING_CONFIRMATION");
    r.clock.adv(11_000);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("CLOSE_PENDING");
    expect(r.store.doc.machine.position?.close?.last).toBe("PARTIAL");
    expect(r.store.doc.machine.latched).toContain("EXIT_NOT_CONFIRMED");
    expect(await r.repo.listTrades()).toHaveLength(0);
    expect(await r.eng.requestClose("MANUAL", r.acc.snap(), "USER_RETRY")).toBe(false);
    expect(r.act.closes).toHaveLength(1);
  });

  it("no effect: no automatic resend; controlled retry allowed after the deadline while the page still shows the full position", async () => {
    const r = await rig();
    await openPosition(r);
    r.act.closeMode = "NO_EFFECT";
    await r.eng.requestClose("MANUAL", r.acc.snap(), "USER");
    r.clock.adv(11_000);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("CLOSE_PENDING");
    expect(await r.eng.requestClose("STOP_LOSS", r.acc.snap(), "AUTO")).toBe(false);
    r.act.closeMode = "CLOSES";
    expect(await r.eng.requestClose("MANUAL", r.acc.snap(), "USER_RETRY")).toBe(true);
    expect(r.act.closes).toHaveLength(2);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("DRY_RUN");
    expect(r.store.doc.machine.latched).toEqual([]);
  });

  it("close NOT_SENT stays CLOSE_PENDING (new entries forbidden) and may be retried", async () => {
    const r = await rig();
    await openPosition(r);
    r.act.closeMode = "NOT_SENT";
    expect(await r.eng.requestClose("MANUAL", r.acc.snap(), "USER")).toBe(false);
    expect(r.eng.state).toBe("CLOSE_PENDING");
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    expect(r.act.entries).toHaveLength(1);
    r.act.closeMode = "CLOSES";
    expect(await r.eng.requestClose("MANUAL", r.acc.snap(), "USER_RETRY")).toBe(true);
  });

  it("stop loss and max hold trigger a single close request", async () => {
    const r = await rig();
    await openPosition(r);
    r.act.closeMode = "NO_EFFECT";
    r.acc.price = 52_690; // −10 − 12 = −22 lines × 46,000 = −1,012,000 ≤ −600,000
    r.acc.lastPriceAt = r.clock.t;
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.store.doc.machine.position?.close?.reason).toBe("STOP_LOSS");
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.act.closes).toHaveLength(1);
    const r2 = await rig();
    await openPosition(r2);
    r2.clock.adv(10 * 60_000);
    r2.acc.lastPriceAt = r2.clock.t;
    await r2.eng.onSnapshot(r2.acc.snap(), null);
    expect(r2.store.doc.machine.position?.close?.reason).toBe("MAX_HOLD");
  });

  it("blocked returns to 0 without our request ⇒ trade finalized as CLOSED_EXTERNALLY, HALTED with FINANCIAL_MISMATCH", async () => {
    const r = await rig();
    await openPosition(r);
    r.acc.blockedAmount = 0;
    r.acc.portfolioValue = 99_500_000;
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("HALTED");
    expect(r.store.doc.machine.latched).toContain("FINANCIAL_MISMATCH");
    const [t] = await r.repo.listTrades();
    expect(t).toMatchObject({ pageConfirmation: "CLOSED_EXTERNALLY", actualPnlToman: -500_000, actualPnlContaminated: true });
    expect(r.store.doc.ledger.realizedActualPnlToman).toBe(-500_000);
  });

  it("contamination: total balance moved differently; contaminated profit is not credited to the daily loss cap", async () => {
    const r = await rig();
    await openPosition(r);
    r.act.closePnl = 300_000;
    r.acc.totalBalance = 1_000_000_000; // unrelated deposit during the trade
    await r.eng.requestClose("MANUAL", r.acc.snap(), "USER");
    await r.eng.onSnapshot(r.acc.snap(), null);
    const [t] = await r.repo.listTrades();
    expect(t!.contaminationReasons).toContain("TOTAL_BALANCE_MOVED_DIFFERENTLY");
    expect(t!.detectedActualCostToman).toBeNull();
    expect(r.store.doc.ledger.realizedActualPnlToman).toBe(0);
  });

  it("closed but portfolio unreadable ⇒ ACTUAL_PNL_UNKNOWN and the day's entries blocked", async () => {
    const r = await rig();
    await openPosition(r);
    await r.eng.requestClose("MANUAL", r.acc.snap(), "USER");
    r.acc.portfolioValue = null;
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("CLOSED_PENDING_CONFIRMATION");
    r.clock.adv(11_000);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect((await r.repo.listTrades())[0]?.pageConfirmation).toBe("ACTUAL_PNL_UNKNOWN");
    expect(r.store.doc.ledger.unknownPnlTrades).toBe(1);
  });
});

describe("emergency stop and stop", () => {
  it("emergency while OPEN: entries locked, position kept and monitored, controlled close still possible; stop refused", async () => {
    const r = await rig();
    await openPosition(r);
    await r.eng.emergency();
    expect(r.eng.state).toBe("OPEN");
    expect(r.store.doc.machine.emergencyStop).toBe(true);
    expect(r.store.doc.machine.position).not.toBeNull();
    expect(await r.eng.stop()).toBe(false);
    expect(await r.eng.startMonitoring()).toBe(false);
    expect(await r.eng.requestClose("EMERGENCY_MANUAL", r.acc.snap(), "USER")).toBe(true);
    await r.eng.onSnapshot(r.acc.snap(), null);
    expect(r.eng.state).toBe("HALTED"); // not re-armed under emergency
    expect(await r.eng.arm(ARM_ACK_TEXT)).toBe(false);
  });

  it("emergency without a position ⇒ HALTED and arm refused until restart", async () => {
    const r = await rig();
    await armed(r);
    await r.eng.emergency();
    expect(r.eng.state).toBe("HALTED");
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    expect(r.act.entries).toHaveLength(0);
    expect(r.eng.lastHaltCauses).toContain("EMERGENCY_STOP");
  });

  it("arm requires the typed acknowledgement and DRY_RUN; dry run never touches the real counter or the actuator", async () => {
    const r = await rig();
    await r.eng.startMonitoring();
    expect(await r.eng.arm(ARM_ACK_TEXT)).toBe(false); // from COLLECTING
    await r.eng.startDryRun();
    expect(await r.eng.arm("demo")).toBe(false);
    await r.eng.onSnapshot(r.acc.snap(), signal(r.clock));
    expect(r.store.doc.ledger.dryRunEntries).toBe(1);
    expect(r.store.doc.ledger.demoExecutions).toBe(0);
    expect(r.act.entries).toHaveLength(0);
  });

  it("leaving the page halts an armed engine but never abandons a position", async () => {
    const r = await rig();
    await armed(r);
    await r.eng.onLeavePage();
    expect(r.eng.state).toBe("HALTED");
    const r2 = await rig();
    await openPosition(r2);
    await r2.eng.onLeavePage();
    expect(r2.eng.state).toBe("OPEN");
    expect(r2.logs.some((l) => l.code === "LEFT_PAGE_WITH_POSITION")).toBe(true);
  });
});

describe("restore after refresh / service-worker restart", () => {
  it("OPEN → RECOVERY_REQUIRED on restart, then page check: consistent ⇒ OPEN", async () => {
    const r = await rig();
    await openPosition(r);
    const r2 = await rig({ repo: r.repo, clock: r.clock, acc: r.acc });
    expect(r2.eng.state).toBe("RECOVERY_REQUIRED");
    expect(r2.eng.needsPageCheck).toBe(true);
    expect(r2.store.doc.machine.position?.tradeId).toBe(r.store.doc.machine.position?.tradeId);
    await r2.eng.onSnapshot(r.acc.snap(), signal(r.clock)); // page checked BEFORE anything else; no entry
    expect(r2.eng.state).toBe("OPEN");
    expect(r2.act.entries).toHaveLength(0);
  });

  it("OPEN at shutdown, closed while offline ⇒ finalized as CLOSED_WHILE_OFFLINE (contaminated), HALTED", async () => {
    const r = await rig();
    await openPosition(r);
    r.acc.blockedAmount = 0;
    r.acc.portfolioValue = 100_400_000;
    const r2 = await rig({ repo: r.repo, clock: r.clock, acc: r.acc });
    await r2.eng.onSnapshot(r.acc.snap(), null);
    expect(r2.eng.state).toBe("HALTED");
    expect((await r.repo.listTrades())[0]).toMatchObject({ pageConfirmation: "CLOSED_WHILE_OFFLINE", actualPnlToman: 400_000, actualPnlContaminated: true });
  });

  it("ENTRY_PENDING at shutdown: increase on the page ⇒ OPEN; no increase ⇒ NOT_OPENED and counter released", async () => {
    for (const opened of [true, false]) {
      const r = await rig();
      await armed(r);
      r.act.entryMode = "OPENS_LATE";
      r.act.onCall = () => {
        throw new Error("simulated crash during actuation");
      };
      await r.eng.onSnapshot(r.acc.snap(), signal(r.clock)).catch(() => undefined);
      // the crash happened after ENTRY_PENDING was persisted
      const persisted = r.store.doc.machine.state;
      expect(["ENTRY_PENDING", "UNKNOWN"]).toContain(persisted);
      if (opened) r.acc.blockedAmount = 4_600_000;
      const r2 = await rig({ repo: r.repo, clock: r.clock, acc: r.acc });
      expect(r2.eng.state).toBe("RECOVERY_REQUIRED");
      await r2.eng.onSnapshot(r.acc.snap(), null);
      expect(r2.eng.state).toBe(opened ? "OPEN" : "HALTED");
      expect(r2.store.doc.ledger.demoExecutions).toBe(opened ? 1 : 0);
    }
  });

  it("CLOSE_PENDING at shutdown and still open ⇒ CLOSE_PENDING again, no automatic resend", async () => {
    const r = await rig();
    await openPosition(r);
    r.act.closeMode = "UNKNOWN";
    await r.eng.requestClose("MANUAL", r.acc.snap(), "USER");
    const r2 = await rig({ repo: r.repo, clock: r.clock, acc: r.acc });
    await r2.eng.onSnapshot(r.acc.snap(), null);
    expect(r2.eng.state).toBe("CLOSE_PENDING");
    expect(r2.act.closes).toHaveLength(0);
  });

  it("ARMED_DEMO is never restored armed; unreadable page keeps RECOVERY_REQUIRED", async () => {
    const r = await rig();
    await armed(r);
    const r2 = await rig({ repo: r.repo, clock: r.clock, acc: r.acc });
    expect(r2.eng.state).toBe("HALTED");
    expect(r2.store.doc.machine.armedAtUtcMs).toBeNull();
    const r3 = await rig();
    await openPosition(r3);
    r3.acc.blockedAmount = null;
    const r4 = await rig({ repo: r3.repo, clock: r3.clock, acc: r3.acc });
    await r4.eng.onSnapshot(r3.acc.snap(), null);
    expect(r4.eng.state).toBe("RECOVERY_REQUIRED");
  });

  it("IndexedDB through the service-worker handler: open position survives a SW restart and a page refresh", async () => {
    const factory = new IDBFactory();
    const url = "https://daryagold.com/market/demo/mazaneh";
    const mk = () => {
      const h = createHandler({ kv: new TypedStore(new MemoryBackend()), fetchJson: async () => ({ status: 500, json: null }), openDb: () => HistoryDb.open(factory) });
      return new MessageExecRepo((q: Request) => h(q, url));
    };
    const r = await rig({ repo: mk() });
    await openPosition(r);
    const r2 = await rig({ repo: mk(), clock: r.clock, acc: r.acc }); // new SW handler + new engine
    expect(r2.eng.state).toBe("RECOVERY_REQUIRED");
    await r2.eng.onSnapshot(r.acc.snap(), null);
    expect(r2.eng.state).toBe("OPEN");
    await r2.eng.requestClose("MANUAL", r.acc.snap(), "USER");
    await r2.eng.onSnapshot(r.acc.snap(), null);
    expect((await mk().listTrades())[0]?.pageConfirmation).toBe("OPEN_AND_CLOSE_CONFIRMED");
  });

  it("a second tab holding a stale document is refused (CAS) and cannot act", async () => {
    const store = new MemoryExecStore();
    const a = await rig({ repo: new MemoryExecRepo(store) });
    const b = await rig({ repo: new MemoryExecRepo(store), clock: a.clock, acc: a.acc, confirm: false });
    await armed(a);
    expect(await b.eng.startMonitoring()).toBe(false);
    expect(b.eng.storageError).toBe(true);
  });
});
