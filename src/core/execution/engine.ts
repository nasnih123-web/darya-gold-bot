/**
 * Demo trade state machine (spec §12, §13, §14, §17, §21). DOM-free: it receives page snapshots
 * and acts only through a PageActuator (Phase 6: NoopActuator in production).
 *
 * Principles
 *  - The DaryaGold page is the source of truth, not the panel. An entry is confirmed ONLY by an
 *    increase of the blocked amount («پرتفوی مسدود») over the value read just before the request,
 *    matching volume × margin. Portfolio value, an enabled close button or a success toast never
 *    count. A close is confirmed ONLY when the blocked amount returns to 0; a partial decrease is
 *    not a close.
 *  - Write-ahead: every transition is persisted (IndexedDB, CAS) BEFORE the actuator is called. If
 *    the write fails, nothing is actuated.
 *  - Uncertainty never resolves optimistically: UNKNOWN → RECOVERY_REQUIRED; only a page re-read
 *    that is unambiguous moves on.
 *  - ActualPnL = PortfolioAfter − PortfolioBefore (with contamination flags); theoretical PnL is
 *    stored beside it and never substituted for it.
 */
import type { DocStore } from "./doc-store";
import type { RiskBook } from "../risk/book";
import type { PageActuator, ActuationResult } from "./actuator";
import type { AccountReading, ExitReason, LatchedCause, MachineDoc, Position } from "./doc";
import { canTransition, POSITION_STATES, restoreAfterRestart, type BotState } from "./state";
import { AbnormalMarketDetector, entryHaltCauses, evaluateEntryGate, type EntrySignal, type GateResult, type HaltCause, type PageSnapshot } from "./gate";
import { computePnl, DEFAULT_COST_CONFIG, roundTripCostLines, type CostConfig } from "../accounting/costs";
import { recordClosedTrade, releaseDemoExecution, reserveDemoExecution, type DailyLedger } from "../risk/daily";
import type { PageConfirmation, TradeRecord } from "./trade-record";
import { isoUtc } from "../export/export";

export type LogFn = (level: "info" | "warn" | "error", code: string, text: string, data?: Readonly<Record<string, unknown>>) => void;

export interface EngineDeps {
  readonly store: DocStore;
  readonly risk: RiskBook;
  readonly actuator: PageActuator;
  readonly now: () => number;
  readonly log: LogFn;
  readonly cost?: CostConfig;
  readonly confirmTimeoutMs?: number;
  readonly closeConfirmTimeoutMs?: number;
  /** Blocked-amount comparison tolerance: |Δ − expected| ≤ max(abs, rel × expected). */
  readonly blockedTolerance?: { readonly abs: number; readonly rel: number };
  readonly priceSilenceLimitMs?: number;
  readonly strategyVersion?: string;
  readonly model?: string;
  readonly provenance?: TradeRecord["provenance"];
}

export const ARM_ACK_TEXT = "دمو";

type Classified = "MATCH" | "FLAT" | "MISMATCH" | "UNREADABLE";

const fin = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

export class TradeEngine {
  readonly abnormal = new AbnormalMarketDetector();
  needsPageCheck = false;
  lastGate: GateResult | null = null;
  lastHaltCauses: HaltCause[] = [];
  abnormalNow = false;
  private lastSignalTried: string | null = null;
  private warnedUnreadable = false;
  private seq = 0;
  private busy = false;
  private readonly cost: CostConfig;
  private readonly confirmMs: number;
  private readonly closeMs: number;
  private readonly tol: { abs: number; rel: number };
  readonly priceSilenceLimitMs: number;

  constructor(private readonly d: EngineDeps) {
    this.cost = d.cost ?? DEFAULT_COST_CONFIG;
    this.confirmMs = d.confirmTimeoutMs ?? 15_000;
    this.closeMs = d.closeConfirmTimeoutMs ?? 15_000;
    this.tol = d.blockedTolerance ?? { abs: 1_000, rel: 0.02 };
    this.priceSilenceLimitMs = d.priceSilenceLimitMs ?? 120_000;
  }

  get m(): MachineDoc {
    return this.d.store.doc.machine;
  }
  get state(): BotState {
    return this.m.state;
  }
  get storageError(): boolean {
    return this.d.store.storageError !== null;
  }
  get actuatorCanAct(): boolean {
    return this.d.actuator.canAct;
  }

  // ───────────────────────────── persistence helpers ─────────────────────────────

  private async go(to: BotState, cause: string, patch: (m: MachineDoc) => Partial<MachineDoc> = () => ({}), ledger?: (l: DailyLedger) => DailyLedger): Promise<boolean> {
    const from = this.m.state;
    if (!canTransition(from, to)) {
      this.d.log("error", "TRANSITION_REFUSED", `انتقال ${from} → ${to} مجاز نیست (${cause}).`);
      return false;
    }
    const at = this.d.now();
    const ok = await this.d.store.update((doc) => ({
      ...doc,
      machine: { ...doc.machine, ...patch(doc.machine), state: to, lastTransition: from !== to ? { from, to, atUtcMs: at, cause } : doc.machine.lastTransition },
      ledger: ledger ? ledger(doc.ledger) : doc.ledger,
    }));
    if (!ok) this.d.log("error", "STORAGE", `ذخیرهٔ انتقال ${from} → ${to} ناموفق بود؛ هیچ اقدامی انجام نشد. (${this.d.store.storageError ?? ""})`);
    else if (from !== to) this.d.log(to === "HALTED" || to === "RECOVERY_REQUIRED" || to === "UNKNOWN" ? "warn" : "info", "TRANSITION", `${from} → ${to}: ${cause}`);
    return ok;
  }

  private patchOnly(patch: (m: MachineDoc) => Partial<MachineDoc>): Promise<boolean> {
    return this.d.store.update((doc) => ({ ...doc, machine: { ...doc.machine, ...patch(doc.machine) } }));
  }

  private latch(m: MachineDoc, ...add: LatchedCause[]): LatchedCause[] {
    return [...new Set([...m.latched, ...add])];
  }
  private unlatch(m: MachineDoc, ...rm: LatchedCause[]): LatchedCause[] {
    return m.latched.filter((c) => !rm.includes(c));
  }

  private reading(s: PageSnapshot): AccountReading {
    return { atUtcMs: s.atUtcMs, totalBalance: s.totalBalance, portfolioValue: s.portfolioValue, blockedAmount: s.blockedAmount, margin: s.margin };
  }

  private near(a: number, b: number, scale: number): boolean {
    return Math.abs(a - b) <= Math.max(this.tol.abs, this.tol.rel * Math.abs(scale));
  }

  /** Classifies the blocked change since `baseline` against the expected increase. */
  classifyIncrease(blockedNow: number | null, baseline: number | null, expected: number): Classified {
    if (!fin(blockedNow) || !fin(baseline) || !fin(expected) || expected <= 0) return "UNREADABLE";
    const delta = blockedNow - baseline;
    if (Math.abs(delta) <= this.tol.abs) return "FLAT";
    if (this.near(delta, expected, expected)) return "MATCH";
    return "MISMATCH";
  }

  costLines(s: PageSnapshot | null): number {
    return roundTripCostLines("THEORETICAL", this.cost, s?.displayedSpreadLines ?? null);
  }

  // ───────────────────────────── restore ─────────────────────────────

  /** Applies the restart mapping. Position states become RECOVERY_REQUIRED and the page is re-checked on the next snapshot. */
  async restore(): Promise<void> {
    const persisted = this.m.state;
    const r = restoreAfterRestart(persisted);
    if (!r.recovered) return;
    this.needsPageCheck = r.needsPageCheck;
    // Direct restore write (not a runtime edge): documented in state.ts › restoreAfterRestart.
    const ok = await this.patchOnly((m) => ({
      state: r.state,
      restoredFrom: persisted,
      armedAtUtcMs: null,
      latched: r.needsPageCheck ? this.latch(m, "POSITION_UNKNOWN") : m.latched,
      lastTransition: { from: persisted, to: r.state, atUtcMs: this.d.now(), cause: "restore after restart" },
    }));
    this.d.log(
      r.needsPageCheck ? "warn" : "info",
      "RESTORED",
      r.needsPageCheck
        ? `وضعیت ${persisted} پس از تازه‌سازی/راه‌اندازی دوباره بازیابی شد؛ موقعیت حفظ شد و پیش از هر کاری صفحه دوباره بررسی می‌شود.`
        : `وضعیت ${persisted} پس از تازه‌سازی به ${r.state} تبدیل شد؛ آماده‌باش دمو هرگز خودکار بازیابی نمی‌شود.`,
    );
    if (!ok) this.d.log("error", "STORAGE", "ذخیرهٔ وضعیت بازیابی‌شده ناموفق بود.");
  }

  // ───────────────────────────── user actions ─────────────────────────────

  async startMonitoring(): Promise<boolean> {
    const m = this.m;
    if (POSITION_STATES.has(m.state)) return this.refuse("شروع پایش با موقعیت باز یا نامشخص مجاز نیست؛ ابتدا وضعیت موقعیت را روشن کنید.");
    if (m.openCheckLock) return this.refuse("ورود قبلی از روی صفحه تأیید نشد؛ فقط «بررسی دوبارهٔ بازشدن از روی صفحه» این قفل را برمی‌دارد.");
    if (m.state === "COLLECTING" || m.state === "DRY_RUN" || m.state === "ARMED_DEMO") return true;
    const prevErr = this.d.store.storageError;
    this.d.store.storageError = null;
    const ok = await this.go("COLLECTING", "user: شروع پایش", (mm) => ({ emergencyStop: false, latched: this.unlatch(mm, "STORAGE_ERROR", "FINANCIAL_MISMATCH") }));
    if (!ok && !this.d.store.storageError) this.d.store.storageError = prevErr;
    return ok;
  }

  async startDryRun(): Promise<boolean> {
    if (this.m.state === "ARMED_DEMO") return this.disarm();
    if (this.m.state === "STOPPED" || this.m.state === "HALTED") if (!(await this.startMonitoring())) return false;
    if (this.m.state !== "COLLECTING") return this.m.state === "DRY_RUN";
    return this.go("DRY_RUN", "user: اجرای خشک");
  }

  /** Explicit demo arm. Requires typing the acknowledgement text; never restored after a restart. */
  async arm(ack: string): Promise<boolean> {
    const m = this.m;
    if (ack.trim() !== ARM_ACK_TEXT) return this.refuse(`برای فعال‌سازی آگاهانه باید «${ARM_ACK_TEXT}» تایپ شود.`);
    if (m.state !== "DRY_RUN") return this.refuse("فعال‌سازی دمو فقط از حالت اجرای خشک ممکن است.");
    if (m.emergencyStop || m.openCheckLock || m.latched.length || this.storageError) return this.refuse("با توقف اضطراری، قفل یا علت توقف فعال، فعال‌سازی دمو ممکن نیست.");
    const blockers = this.d.actuator.readiness?.() ?? [];
    if (blockers.length) return this.refuse(`فعال‌سازی دمو ممکن نیست: ${blockers.join("؛ ")}`);
    const ok = await this.go("ARMED_DEMO", "user: explicit demo arm", () => ({ armedAtUtcMs: this.d.now() }));
    if (ok && !this.d.actuator.canAct) this.d.log("warn", "ARMED_NOOP", "حالت دمو فعال شد ولی اجراکنندهٔ کلیک وصل نیست: هیچ کلیکی انجام نمی‌شود و هر ورود با «ارسال نشد» برمی‌گردد.");
    return ok;
  }

  disarm(): Promise<boolean> {
    if (this.m.state !== "ARMED_DEMO") return Promise.resolve(this.m.state === "DRY_RUN");
    return this.go("DRY_RUN", "user: disarm", () => ({ armedAtUtcMs: null }));
  }

  async stop(): Promise<boolean> {
    if (POSITION_STATES.has(this.m.state)) return this.refuse("توقف با موقعیت باز یا نامشخص مجاز نیست (موقعیت رها نمی‌شود). از توقف اضطراری یا بستن کنترل‌شده استفاده کنید.");
    return this.go("STOPPED", "user: توقف", () => ({ armedAtUtcMs: null }));
  }

  /** Locks new entries immediately; keeps monitoring and the controlled close of an open position. Never deletes position data. */
  async emergency(): Promise<boolean> {
    const s = this.m.state;
    if (POSITION_STATES.has(s)) {
      const ok = await this.patchOnly(() => ({ emergencyStop: true, armedAtUtcMs: null }));
      this.d.log("error", "EMERGENCY", "توقف اضطراری: ورود جدید قفل شد. موقعیت حفظ شده و پایش آن ادامه دارد؛ بستن کنترل‌شده همچنان ممکن است.");
      return ok;
    }
    const ok = s === "STOPPED" || s === "HALTED" ? await this.patchOnly(() => ({ emergencyStop: true, armedAtUtcMs: null })) : await this.go("HALTED", "emergency stop", () => ({ emergencyStop: true, armedAtUtcMs: null }));
    this.d.log("error", "EMERGENCY", "توقف اضطراری فعال شد؛ ورود جدید قفل است. موقعیت بازی ثبت نشده است.");
    return ok;
  }

  /** Halts data collection for a collection-blocking cause (page/price/demo). Position states are never left. */
  async haltCollection(cause: string): Promise<void> {
    const s = this.m.state;
    if (s === "COLLECTING" || s === "DRY_RUN" || s === "ARMED_DEMO") await this.go("HALTED", cause, () => ({ armedAtUtcMs: null }));
  }

  /** Leaving the demo page: active states halt; a position is kept and loudly reported. */
  async onLeavePage(): Promise<void> {
    if (POSITION_STATES.has(this.m.state)) {
      this.d.log("error", "LEFT_PAGE_WITH_POSITION", "از صفحهٔ دمو خارج شدید در حالی که موقعیت باز یا نامشخص است؛ پایش متوقف است و خطر بازماندن موقعیت وجود دارد.");
      return;
    }
    await this.haltCollection("leaving the demo page");
  }

  private refuse(text: string): false {
    this.d.log("warn", "REFUSED", text);
    return false;
  }

  // ───────────────────────────── snapshot loop ─────────────────────────────

  /** Called on every page read. `signal` is the current strategy signal, if any. */
  async onSnapshot(snap: PageSnapshot | null, signal: EntrySignal | null): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.abnormalNow = this.abnormal.observe(snap);
      await this.d.risk.tickClock();
      if (this.needsPageCheck) {
        if (snap) await this.recheck(snap, "RESTORE");
      } else {
        switch (this.m.state) {
          case "OPEN_PENDING_CONFIRMATION":
            if (snap) await this.confirmOpen(snap);
            break;
          case "OPEN":
            if (snap) await this.monitorOpen(snap);
            break;
          case "CLOSE_PENDING":
            if (snap) await this.monitorClosePending(snap);
            break;
          case "CLOSED_PENDING_CONFIRMATION":
            if (snap) await this.confirmClose(snap);
            break;
          case "UNKNOWN":
            await this.go("RECOVERY_REQUIRED", "uncertain actuation is always escalated", (m) => ({ latched: this.latch(m, "POSITION_UNKNOWN") }));
            break;
          case "DRY_RUN":
          case "ARMED_DEMO":
            if (!snap || !snap.hostOk || !snap.pathOk) await this.haltCollection("page changed");
            else if (this.m.latched.length) await this.haltCollection(`latched: ${this.m.latched.join(",")}`);
            else if (signal) await this.tryEnter(snap, signal);
            break;
          default:
            break;
        }
      }
      this.refreshView(snap, signal);
    } finally {
      this.busy = false;
    }
  }

  /** Recomputes the displayed gate and halt causes without acting. */
  refreshView(snap: PageSnapshot | null, signal: EntrySignal | null): GateResult {
    const view = snap ? this.d.risk.view(snap, this.costLines(snap), this.cost.tomanPerLinePerVolume) : null;
    const asArmed = this.m.state === "DRY_RUN" ? { ...this.m, state: "ARMED_DEMO" as const } : this.m;
    this.lastGate = evaluateEntryGate({ snap, machine: asArmed, risk: view, signal, storageError: this.storageError, abnormalMarket: this.abnormalNow, priceSilenceLimitMs: this.priceSilenceLimitMs, tomanPerLinePerVolume: this.cost.tomanPerLinePerVolume, nowUtcMs: this.d.now() });
    this.lastHaltCauses = entryHaltCauses({ snap, machine: this.m, storageError: this.storageError, abnormalMarket: this.abnormalNow, allowedVolume: view?.sizing.volume ?? null, priceSilenceLimitMs: this.priceSilenceLimitMs });
    return this.lastGate;
  }

  /**
   * Independent gate evaluation used by the click executor IMMEDIATELY before an entry click: a fresh
   * page snapshot, the machine treated as ARMED_DEMO without a position (locks, latched causes and
   * emergency still count). Pure: does not change lastGate or any state.
   */
  gateForFreshEntry(snap: PageSnapshot | null, signal: EntrySignal | null): GateResult {
    const view = snap ? this.d.risk.view(snap, this.costLines(snap), this.cost.tomanPerLinePerVolume) : null;
    const machine = { ...this.m, state: "ARMED_DEMO" as const, position: null };
    return evaluateEntryGate({ snap, machine, risk: view, signal, storageError: this.storageError, abnormalMarket: this.abnormalNow, priceSilenceLimitMs: this.priceSilenceLimitMs, tomanPerLinePerVolume: this.cost.tomanPerLinePerVolume, nowUtcMs: this.d.now() });
  }

  // ───────────────────────────── entry ─────────────────────────────

  private async tryEnter(snap: PageSnapshot, signal: EntrySignal): Promise<void> {
    if (signal.id === this.lastSignalTried) return;
    this.lastSignalTried = signal.id;
    const gate = this.refreshView(snap, signal);
    const dry = this.m.state === "DRY_RUN";
    if (!gate.ok) {
      this.d.log("info", dry ? "DRY_RUN_REJECT" : "ENTRY_REJECT", `سیگنال ${signal.direction} رد شد: ${gate.checks.filter((c) => !c.ok).map((c) => `${c.id} (${c.detail})`).join("؛ ")}`);
      return;
    }
    const view = this.d.risk.view(snap, this.costLines(snap), this.cost.tomanPerLinePerVolume);
    const volume = view.sizing.volume as number;
    if (dry) {
      await this.d.risk.recordDryRun();
      this.d.log("info", "DRY_RUN_ENTRY", `اجرای خشک: ورود فرضی ${signal.direction} حجم ${volume} (همهٔ ۱۰ شرط برقرار). هیچ کلیکی انجام نشد و شمارندهٔ واقعی تغییر نکرد.`);
      return;
    }
    const now = this.d.now();
    const pos: Position = {
      tradeId: `dg-${now.toString(36)}-${(this.seq += 1)}`,
      signalId: signal.id,
      side: signal.direction,
      volume,
      entryReason: signal.reason,
      strategyVersion: this.d.strategyVersion ?? "latency-0.6.0",
      model: this.d.model ?? "lag+fair-value",
      dataQuality: [],
      entryDisplayedPrice: snap.price,
      entryPriceKind: "DISPLAYED_INDICATIVE",
      bid: null,
      ask: null,
      before: this.reading(snap),
      marginPerVolume: snap.margin as number,
      expectedBlockedIncrease: volume * (snap.margin as number),
      takeProfitToman: view.profile.takeProfitToman * volume,
      stopLossToman: view.profile.stopLossToman * volume,
      estimatedCostToman: this.costLines(snap) * this.cost.tomanPerLinePerVolume * volume,
      entryRequestedAtUtcMs: now,
      entryActuation: null,
      confirmDeadlineUtcMs: null,
      openedAtUtcMs: null,
      afterOpen: null,
      close: null,
      contamination: [],
    };
    // Write-ahead: baseline + reserved counter are durable before anything is asked of the page.
    if (!(await this.go("ENTRY_PENDING", "entry gate passed", () => ({ position: pos }), reserveDemoExecution))) return;
    const res = await this.safeActuate(() => this.d.actuator.requestEntry({ tradeId: pos.tradeId, side: pos.side, volume: pos.volume }));
    if (res.status === "NOT_SENT") {
      const to = this.m.emergencyStop ? "HALTED" : "ARMED_DEMO";
      await this.go(to, `actuator NOT_SENT: ${res.detail}`, () => ({ position: null }), releaseDemoExecution);
      this.d.log("warn", "ENTRY_NOT_SENT", `ورود ارسال نشد (${res.detail})؛ شمارنده برگشت و موقعیتی ثبت نشد.`);
    } else if (res.status === "SENT") {
      await this.go("OPEN_PENDING_CONFIRMATION", "actuator SENT — waiting for the blocked amount", (m) => ({ position: { ...(m.position as Position), entryActuation: "SENT", confirmDeadlineUtcMs: this.d.now() + this.confirmMs } }));
    } else {
      await this.go("UNKNOWN", `actuator UNKNOWN: ${res.detail}`, (m) => ({ position: { ...(m.position as Position), entryActuation: "UNKNOWN" }, latched: this.latch(m, "POSITION_UNKNOWN") }));
    }
  }

  private async safeActuate(fn: () => Promise<ActuationResult>): Promise<ActuationResult> {
    try {
      const r = await fn();
      if (r.status !== "NOT_SENT" && r.status !== "SENT" && r.status !== "UNKNOWN") return { status: "UNKNOWN", detail: "invalid actuator answer" };
      return r;
    } catch (e) {
      return { status: "UNKNOWN", detail: `actuator threw: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  private pageNumbers(p: Position, s: PageSnapshot): string {
    return `مسدود پیش ${p.before.blockedAmount ?? "نامشخص"} → اکنون ${s.blockedAmount ?? "نامشخص"} (انتظار +${p.expectedBlockedIncrease})؛ پرتفو پیش ${p.before.portfolioValue ?? "نامشخص"} → اکنون ${s.portfolioValue ?? "نامشخص"}؛ دکمهٔ بستن فعال: ${s.closeButtonEnabled === undefined ? "نامشخص" : s.closeButtonEnabled ? "بله" : "خیر"} (معیار نیست)`;
  }

  private async confirmOpen(s: PageSnapshot): Promise<void> {
    const p = this.m.position as Position;
    const now = this.d.now();
    const deadlinePassed = now >= (p.confirmDeadlineUtcMs ?? 0);
    const c = this.classifyIncrease(s.blockedAmount, p.before.blockedAmount, p.expectedBlockedIncrease);
    if (c === "MATCH") {
      await this.go("OPEN", "blocked amount increased as expected", (m) => ({ position: { ...(m.position as Position), openedAtUtcMs: now, afterOpen: this.reading(s) } }));
      this.d.log("info", "OPEN_CONFIRMED", `بازشدن از روی صفحه تأیید شد: ${this.pageNumbers(p, s)}`);
      return;
    }
    if (c === "MISMATCH") {
      await this.go("RECOVERY_REQUIRED", "blocked increase does not match volume × margin", (m) => ({ position: { ...(m.position as Position), contamination: [...p.contamination, "BLOCKED_MISMATCH_AT_OPEN"] }, latched: this.latch(m, "POSITION_UNKNOWN", "FINANCIAL_MISMATCH") }));
      this.d.log("error", "OPEN_MISMATCH", `افزایش مبلغ مسدود با حجم/وجه تضمین نمی‌خواند: ${this.pageNumbers(p, s)}`);
      return;
    }
    if (!deadlinePassed) return;
    if (c === "UNREADABLE") {
      await this.go("RECOVERY_REQUIRED", "page unreadable at the confirmation deadline", (m) => ({ latched: this.latch(m, "POSITION_UNKNOWN") }));
      this.d.log("error", "OPEN_UNREADABLE", `تا مهلت تأیید، مبلغ مسدود خوانا نبود: ${this.pageNumbers(p, s)}`);
      return;
    }
    // FLAT at the deadline ⇒ phantom: drop it, restore the counter, lock new trades, persist.
    const rec = this.buildRecord(p, s, null, "NOT_OPENED", null);
    await this.persistTrade(rec);
    await this.go(
      "HALTED",
      "no blocked increase — phantom position dropped",
      (m) => ({
        position: null,
        armedAtUtcMs: null,
        openCheckLock: { atUtcMs: now, blockedBefore: p.before.blockedAmount, blockedSeen: s.blockedAmount, portfolioBefore: p.before.portfolioValue, portfolioSeen: s.portfolioValue, candidate: p },
        latched: this.latch(m, "ENTRY_NOT_CONFIRMED"),
      }),
      releaseDemoExecution,
    );
    this.d.log("error", "ENTRY_NOT_CONFIRMED", `ورود از روی صفحه تأیید نشد؛ موقعیت خیالی حذف و شمارنده برگردانده شد. معاملهٔ تازه متوقف است تا «بررسی دوبارهٔ بازشدن از روی صفحه». ${this.pageNumbers(p, s)}`);
  }

  // ───────────────────────────── open position ─────────────────────────────

  theoreticalNet(p: Position, exitPrice: number | null, s: PageSnapshot | null): { gross: number; net: number } | null {
    if (!fin(p.entryDisplayedPrice) || !fin(exitPrice)) return null;
    try {
      const r = computePnl({ side: p.side, entry: { value: p.entryDisplayedPrice, kind: "DISPLAYED_INDICATIVE" }, exit: { value: exitPrice, kind: "DISPLAYED_INDICATIVE" }, volume: p.volume }, this.cost, s?.displayedSpreadLines ?? null);
      return { gross: r.grossToman, net: r.netToman };
    } catch {
      return null;
    }
  }

  private async monitorOpen(s: PageSnapshot): Promise<void> {
    const p = this.m.position as Position;
    const openBlocked = p.afterOpen?.blockedAmount ?? null;
    if (!fin(s.blockedAmount) || !fin(openBlocked)) {
      if (!this.warnedUnreadable) this.d.log("error", "OPEN_UNMONITORED", "اطلاعات حساب خوانا نیست؛ موقعیت باز است و خطر بازماندن آن وجود دارد (حد ضرر داخلی تضمینی نیست).");
      this.warnedUnreadable = true;
      return;
    }
    if (Math.abs(s.blockedAmount) <= this.tol.abs) {
      await this.finalize(s, "EXTERNAL_CLOSE", "CLOSED_EXTERNALLY", "OPEN");
      return;
    }
    if (!this.near(s.blockedAmount, openBlocked, p.expectedBlockedIncrease)) {
      await this.go("RECOVERY_REQUIRED", "blocked amount changed unexpectedly while open", (m) => ({ latched: this.latch(m, "POSITION_UNKNOWN") }));
      this.d.log("error", "OPEN_BLOCKED_CHANGED", `مبلغ مسدود هنگام باز بودن موقعیت به‌طور غیرمنتظره تغییر کرد: ${openBlocked} → ${s.blockedAmount}`);
      return;
    }
    const priceOk = s.priceStatus === "OK" && fin(s.price) && fin(s.msSincePriceSeen) && s.msSincePriceSeen <= this.priceSilenceLimitMs;
    if (!priceOk) {
      if (!this.warnedUnreadable) this.d.log("error", "OPEN_UNMONITORED", "قیمت صفحه نامعتبر/قطع است؛ حد سود/ضرر داخلی قابل‌ارزیابی نیست و خطر بازماندن موقعیت وجود دارد.");
      this.warnedUnreadable = true;
    } else this.warnedUnreadable = false;
    const now = this.d.now();
    const t = priceOk ? this.theoreticalNet(p, s.price, s) : null;
    let reason: ExitReason | null = null;
    if (t && t.net >= p.takeProfitToman) reason = "TAKE_PROFIT";
    else if (t && t.net <= -p.stopLossToman) reason = "STOP_LOSS";
    else if (p.openedAtUtcMs !== null && now - p.openedAtUtcMs >= this.d.risk.settings.maxHoldMs) reason = "MAX_HOLD";
    if (reason) await this.requestClose(reason, s, "AUTO");
  }

  /**
   * Close request. AUTO/USER from OPEN; USER_RETRY from CLOSE_PENDING only when re-sending is
   * provably safe: the previous request certainly did not reach the page (NOT_SENT), or its
   * deadline passed and the page still shows the full position (blocked unchanged). After a
   * PARTIAL decrease a retry is refused (recovery needed). Emergency stop never blocks a close.
   */
  async requestClose(reason: ExitReason, s: PageSnapshot | null, mode: "AUTO" | "USER" | "USER_RETRY"): Promise<boolean> {
    const st = this.m.state;
    const p = this.m.position;
    if (!p) return this.refuse("موقعیتی برای بستن ثبت نشده است.");
    if (st === "OPEN") {
      if (mode === "USER_RETRY") mode = "USER";
      const ok = await this.go("CLOSE_PENDING", `close requested (${reason})`, (m) => ({
        position: { ...(m.position as Position), close: { reason, requestedAtUtcMs: this.d.now(), attempts: 1, last: null, deadlineUtcMs: null, exitDisplayedPrice: s?.price ?? null } },
      }));
      if (!ok) return false;
    } else if (st === "CLOSE_PENDING") {
      if (mode !== "USER_RETRY") return this.refuse("درخواست بستن قبلاً ارسال شده؛ تکرار خودکار ممنوع است. از «تلاش مجدد کنترل‌شده برای بستن» استفاده کنید.");
      const c = p.close;
      const openBlocked = p.afterOpen?.blockedAmount ?? null;
      const stillFull = !!s && fin(s.blockedAmount) && fin(openBlocked) && this.near(s.blockedAmount, openBlocked, p.expectedBlockedIncrease);
      const deadlinePassed = !!c && c.deadlineUtcMs !== null && this.d.now() >= c.deadlineUtcMs;
      const safe = !!c && (c.last === "NOT_SENT" || ((c.last === "NO_EFFECT" || c.last === "UNKNOWN" || c.last === "SENT") && deadlinePassed && stillFull));
      if (!safe) return this.refuse(`تلاش مجدد بستن ایمن نیست (آخرین وضعیت: ${c?.last ?? "نامشخص"}؛ مسدود فعلی ${s?.blockedAmount ?? "نامشخص"}). ابتدا وضعیت را از روی صفحه بررسی کنید.`);
      if (!(await this.patchOnly((m) => ({ position: { ...(m.position as Position), close: { ...(c as NonNullable<Position["close"]>), attempts: (c?.attempts ?? 0) + 1, last: null } } })))) return false;
    } else {
      return this.refuse(`در وضعیت ${st} بستن ممکن نیست.`);
    }
    const cur = this.m.position as Position;
    const res = await this.safeActuate(() => this.d.actuator.requestClose({ tradeId: cur.tradeId, side: cur.side, volume: cur.volume }));
    const setLast = (last: NonNullable<Position["close"]>["last"], deadline: number | null) => (m: MachineDoc) => ({ position: { ...(m.position as Position), close: { ...((m.position as Position).close as NonNullable<Position["close"]>), last, deadlineUtcMs: deadline } } });
    if (res.status === "SENT") return this.go("CLOSED_PENDING_CONFIRMATION", "close actuator SENT — waiting for blocked = 0", setLast("SENT", this.d.now() + this.closeMs));
    await this.patchOnly(setLast(res.status, res.status === "UNKNOWN" ? this.d.now() + this.closeMs : null));
    this.d.log("warn", "CLOSE_NOT_CONFIRMED", `درخواست بستن: ${res.status} (${res.detail}). وضعیت CLOSE_PENDING باقی می‌ماند و ورود جدید ممنوع است.`);
    return false;
  }

  private async monitorClosePending(s: PageSnapshot): Promise<void> {
    const p = this.m.position as Position;
    if (!fin(s.blockedAmount)) return;
    if (Math.abs(s.blockedAmount) <= this.tol.abs) {
      await this.finalize(s, p.close?.reason ?? "MANUAL", "OPEN_AND_CLOSE_CONFIRMED", "CLOSE_PENDING");
      return;
    }
    const openBlocked = p.afterOpen?.blockedAmount ?? null;
    if (fin(openBlocked) && s.blockedAmount > openBlocked + Math.max(this.tol.abs, this.tol.rel * p.expectedBlockedIncrease)) {
      await this.go("RECOVERY_REQUIRED", "blocked increased while closing", (m) => ({ latched: this.latch(m, "POSITION_UNKNOWN", "FINANCIAL_MISMATCH") }));
    }
  }

  private async confirmClose(s: PageSnapshot): Promise<void> {
    const p = this.m.position as Position;
    const c = p.close as NonNullable<Position["close"]>;
    const deadlinePassed = this.d.now() >= (c.deadlineUtcMs ?? 0);
    const openBlocked = p.afterOpen?.blockedAmount ?? null;
    if (!fin(s.blockedAmount)) {
      if (deadlinePassed) await this.go("RECOVERY_REQUIRED", "page unreadable at the close deadline", (m) => ({ latched: this.latch(m, "POSITION_UNKNOWN") }));
      return;
    }
    if (Math.abs(s.blockedAmount) <= this.tol.abs) {
      if (!fin(s.portfolioValue) && !deadlinePassed) return; // wait for the portfolio to become readable
      await this.finalize(s, c.reason, "OPEN_AND_CLOSE_CONFIRMED", "CLOSED_PENDING_CONFIRMATION");
      return;
    }
    if (fin(openBlocked) && s.blockedAmount > openBlocked + Math.max(this.tol.abs, this.tol.rel * p.expectedBlockedIncrease)) {
      await this.go("RECOVERY_REQUIRED", "blocked increased after close request", (m) => ({ latched: this.latch(m, "POSITION_UNKNOWN", "FINANCIAL_MISMATCH") }));
      return;
    }
    if (!deadlinePassed) return;
    const partial = fin(openBlocked) && s.blockedAmount < openBlocked - Math.max(this.tol.abs, this.tol.rel * p.expectedBlockedIncrease);
    await this.go("CLOSE_PENDING", partial ? "partial blocked decrease is not a close" : "blocked unchanged by the close deadline", (m) => ({
      position: { ...(m.position as Position), close: { ...c, last: partial ? "PARTIAL" : "NO_EFFECT" } },
      latched: this.latch(m, "EXIT_NOT_CONFIRMED"),
    }));
    this.d.log("error", "EXIT_NOT_CONFIRMED", `بسته‌شدن تأیید نشد (${partial ? "کاهش جزئی مسدود، نه صفر" : "بدون تغییر"}): مسدود ${openBlocked} → ${s.blockedAmount}. ورود جدید ممنوع است.`);
  }

  // ───────────────────────────── re-check / recovery ─────────────────────────────

  /**
   * Page re-check. «بررسی دوبارهٔ بازشدن از روی صفحه» (phantom lock), «بررسی دوبارهٔ وضعیت
   * موقعیت» (UNKNOWN / RECOVERY_REQUIRED) and the automatic check after a restore all land here.
   * It only reads; it never actuates.
   */
  async recheck(s: PageSnapshot, source: "USER" | "RESTORE"): Promise<string> {
    const m = this.m;
    if (source === "RESTORE") this.needsPageCheck = false;
    if (m.openCheckLock && source === "USER") {
      const lock = m.openCheckLock;
      const c = this.classifyIncrease(s.blockedAmount, lock.blockedBefore, lock.candidate.expectedBlockedIncrease);
      if (c === "UNREADABLE") return this.note("مبلغ مسدود خوانا نیست؛ قفل باقی ماند.");
      if (c === "FLAT") {
        await this.patchOnly((mm) => ({ openCheckLock: null, latched: this.unlatch(mm, "ENTRY_NOT_CONFIRMED") }));
        return this.note(`بررسی دوباره: موقعیتی باز نیست (مسدود ${s.blockedAmount}). قفل برداشته شد؛ شروع دوباره با دستور کاربر.`);
      }
      if (c === "MATCH") {
        await this.go(
          "OPEN",
          "late open confirmed by user re-check",
          (mm) => ({ openCheckLock: null, latched: this.unlatch(mm, "ENTRY_NOT_CONFIRMED"), position: { ...lock.candidate, openedAtUtcMs: this.d.now(), afterOpen: this.reading(s), contamination: [...lock.candidate.contamination, "LATE_CONFIRMATION"] } }),
          reserveDemoExecution,
        );
        return this.note("بررسی دوباره: موقعیت با تأخیر باز شده است؛ پایش ادامه دارد.");
      }
      await this.go("RECOVERY_REQUIRED", "user re-check: unexpected blocked amount", (mm) => ({ openCheckLock: null, position: { ...lock.candidate, contamination: [...lock.candidate.contamination, "BLOCKED_MISMATCH_AT_RECHECK"] }, latched: this.latch(mm, "POSITION_UNKNOWN") }), reserveDemoExecution);
      return this.note(`بررسی دوباره: مبلغ مسدود غیرمنتظره است (${s.blockedAmount})؛ بازیابی لازم است.`);
    }
    if (m.state !== "RECOVERY_REQUIRED" && m.state !== "UNKNOWN") return this.note("در این وضعیت بررسی دوباره‌ای لازم نیست.");
    if (m.state === "UNKNOWN") await this.go("RECOVERY_REQUIRED", "re-check of an uncertain actuation", (mm) => ({ latched: this.latch(mm, "POSITION_UNKNOWN") }));
    const p = this.m.position;
    if (!p) {
      await this.go("HALTED", "recovery without a recorded position", (mm) => ({ latched: this.unlatch(mm, "POSITION_UNKNOWN") }));
      return this.note("موقعیتی ثبت نشده بود؛ متوقف شد.");
    }
    if (!fin(s.blockedAmount)) return this.note("مبلغ مسدود خوانا نیست؛ بازیابی منتظر صفحه است.");
    if (p.openedAtUtcMs === null) {
      const c = this.classifyIncrease(s.blockedAmount, p.before.blockedAmount, p.expectedBlockedIncrease);
      if (c === "MATCH") {
        await this.go("OPEN", `${source} re-check: open confirmed`, (mm) => ({ latched: this.unlatch(mm, "POSITION_UNKNOWN"), position: { ...p, openedAtUtcMs: this.d.now(), afterOpen: this.reading(s), contamination: [...p.contamination, source === "RESTORE" ? "CONFIRMED_AFTER_RESTART" : "CONFIRMED_BY_RECHECK"] } }));
        return this.note("بازشدن موقعیت از روی صفحه تأیید شد.");
      }
      if (c === "FLAT") {
        await this.persistTrade(this.buildRecord(p, s, null, "NOT_OPENED", null));
        await this.go("HALTED", `${source} re-check: no position on the page`, (mm) => ({ position: null, latched: this.unlatch(mm, "POSITION_UNKNOWN") }), releaseDemoExecution);
        return this.note("صفحه موقعیتی نشان نمی‌دهد؛ تلاش ورود به‌عنوان «باز نشد» ثبت و شمارنده برگردانده شد.");
      }
      return this.note(`مبلغ مسدود با ورود ثبت‌شده نمی‌خواند (${p.before.blockedAmount} → ${s.blockedAmount})؛ بازیابی دستی لازم است.`);
    }
    const openBlocked = p.afterOpen?.blockedAmount ?? null;
    if (Math.abs(s.blockedAmount) <= this.tol.abs) {
      await this.finalize(s, source === "RESTORE" ? "CLOSED_WHILE_OFFLINE" : (p.close?.reason ?? "EXTERNAL_CLOSE"), source === "RESTORE" ? "CLOSED_WHILE_OFFLINE" : "CLOSED_EXTERNALLY", "RECOVERY_REQUIRED");
      return this.note("موقعیت از روی صفحه بسته است؛ معامله نهایی شد.");
    }
    if (fin(openBlocked) && this.near(s.blockedAmount, openBlocked, p.expectedBlockedIncrease)) {
      if (p.close) {
        await this.go("CLOSE_PENDING", `${source} re-check: still open after a close request (no automatic resend)`, (mm) => ({ latched: this.unlatch(mm, "POSITION_UNKNOWN"), position: { ...p, close: { ...(p.close as NonNullable<Position["close"]>), last: p.close?.last === "NOT_SENT" ? "NOT_SENT" : "UNKNOWN", deadlineUtcMs: this.d.now() } } }));
        return this.note("موقعیت هنوز باز است؛ درخواست بستن قبلی نامشخص است. بستن فقط با «تلاش مجدد کنترل‌شده».");
      }
      await this.go("OPEN", `${source} re-check: position consistent`, (mm) => ({ latched: this.unlatch(mm, "POSITION_UNKNOWN") }));
      return this.note("موقعیت باز و سازگار با صفحه است؛ پایش ادامه دارد.");
    }
    return this.note(`مبلغ مسدود (${s.blockedAmount}) با موقعیت ثبت‌شده (${openBlocked}) نمی‌خواند؛ بازیابی دستی لازم است.`);
  }

  private note(t: string): string {
    this.d.log("info", "RECHECK", t);
    return t;
  }

  // ───────────────────────────── finalize ─────────────────────────────

  private async finalize(s: PageSnapshot, exitReason: ExitReason, confirmation: PageConfirmation, from: BotState): Promise<void> {
    const p = this.m.position as Position;
    const actual = fin(s.portfolioValue) && fin(p.before.portfolioValue) ? s.portfolioValue - p.before.portfolioValue : null;
    const rec = this.buildRecord(p, s, exitReason, actual === null ? "ACTUAL_PNL_UNKNOWN" : confirmation, actual);
    await this.persistTrade(rec);
    const external = confirmation === "CLOSED_EXTERNALLY" || confirmation === "CLOSED_WHILE_OFFLINE";
    const toArmed = !external && !this.m.emergencyStop && this.m.armedAtUtcMs !== null && (from === "CLOSE_PENDING" || from === "CLOSED_PENDING_CONFIRMATION");
    // Contaminated profit is not credited against the daily loss cap; contaminated loss is.
    const counted = actual === null ? null : rec.actualPnlContaminated ? Math.min(0, actual) : actual;
    // After-close behaviour is a user setting (owner question open); the default returns to DRY_RUN.
    const stayArmed = toArmed && this.d.risk.settings.afterClose === "STAY_ARMED";
    const target: BotState = stayArmed ? "ARMED_DEMO" : toArmed ? "DRY_RUN" : "HALTED";
    await this.go(
      target,
      `close confirmed by the page (${confirmation})`,
      (m) => ({ position: null, armedAtUtcMs: stayArmed ? m.armedAtUtcMs : null, latched: external ? [...new Set<LatchedCause>([...this.unlatchM(m), "FINANCIAL_MISMATCH"])] : this.unlatchM(m) }),
      (l) => recordClosedTrade(l, counted, this.d.now()),
    );
    this.d.log(
      rec.actualPnlContaminated || actual === null ? "warn" : "info",
      "CLOSE_CONFIRMED",
      `بسته‌شدن از روی صفحه تأیید شد (${exitReason}). سود واقعی پرتفو: ${actual ?? "نامشخص"}${rec.actualPnlContaminated ? ` — آلوده: ${rec.contaminationReasons.join("، ")}` : ""}؛ نظری خالص: ${rec.theoreticalNetToman ?? "نامشخص"}.`,
    );
  }

  private unlatchM(m: MachineDoc): LatchedCause[] {
    return this.unlatch(m, "EXIT_NOT_CONFIRMED", "POSITION_UNKNOWN");
  }

  private async persistTrade(rec: TradeRecord): Promise<void> {
    try {
      await this.d.store.repo.putTrade(rec);
    } catch (e) {
      this.d.store.storageError = `trade record write failed: ${e instanceof Error ? e.message : String(e)}`;
      this.d.log("error", "STORAGE", "ثبت رکورد معامله ناموفق بود؛ ورود جدید ممنوع است.");
    }
  }

  buildRecord(p: Position, s: PageSnapshot, exitReason: ExitReason | null, confirmation: PageConfirmation, actual: number | null): TradeRecord {
    const now = this.d.now();
    const exitPrice = confirmation === "NOT_OPENED" ? null : (p.close?.exitDisplayedPrice ?? s.price);
    const t = confirmation === "NOT_OPENED" ? null : this.theoreticalNet(p, exitPrice, s);
    const reasons = [...p.contamination];
    if (confirmation === "CLOSED_EXTERNALLY" || confirmation === "CLOSED_WHILE_OFFLINE") reasons.push(confirmation);
    if (confirmation !== "NOT_OPENED") {
      if (!fin(p.before.portfolioValue)) reasons.push("PORTFOLIO_BEFORE_UNKNOWN");
      if (!fin(s.portfolioValue)) reasons.push("PORTFOLIO_AFTER_UNREADABLE");
      if (fin(s.totalBalance) && fin(p.before.totalBalance) && actual !== null && Math.abs(s.totalBalance - p.before.totalBalance - actual) > Math.max(this.tol.abs, 0.001 * Math.abs(p.before.totalBalance))) reasons.push("TOTAL_BALANCE_MOVED_DIFFERENTLY");
      if (t && actual !== null && Math.abs(actual - t.net) > Math.max(3 * p.estimatedCostToman, 500_000)) reasons.push("ACTUAL_VS_THEORETICAL_GAP");
    }
    const contaminated = reasons.length > 0;
    return {
      provenance: this.d.provenance ?? "DEMO_EXECUTION",
      id: p.tradeId,
      createdAtUtcMs: p.entryRequestedAtUtcMs,
      createdAtIso: isoUtc(p.entryRequestedAtUtcMs),
      side: p.side,
      volume: p.volume,
      entryDisplayedPrice: p.entryDisplayedPrice,
      entryPriceKind: p.entryPriceKind,
      exitDisplayedPrice: exitPrice,
      exitPriceKind: exitPrice === null ? null : "DISPLAYED_INDICATIVE",
      bid: p.bid,
      ask: p.ask,
      totalBalanceBefore: p.before.totalBalance,
      portfolioBefore: p.before.portfolioValue,
      totalBalanceAfter: confirmation === "NOT_OPENED" ? null : s.totalBalance,
      portfolioAfter: confirmation === "NOT_OPENED" ? null : s.portfolioValue,
      blockedBefore: p.before.blockedAmount,
      blockedAfterEntry: confirmation === "NOT_OPENED" ? s.blockedAmount : (p.afterOpen?.blockedAmount ?? null),
      estimatedSpreadCostToman: p.estimatedCostToman,
      detectedActualCostToman: t && actual !== null && !contaminated ? t.gross - actual : null,
      theoreticalGrossToman: t ? t.gross : null,
      theoreticalNetToman: t ? t.net : null,
      actualPnlToman: actual,
      actualPnlContaminated: confirmation === "NOT_OPENED" ? false : contaminated,
      contaminationReasons: confirmation === "NOT_OPENED" ? [] : reasons,
      takeProfitToman: p.takeProfitToman,
      stopLossToman: p.stopLossToman,
      entryReason: p.entryReason,
      exitReason,
      openedAtUtcMs: p.openedAtUtcMs,
      closedAtUtcMs: confirmation === "NOT_OPENED" ? null : now,
      durationMs: p.openedAtUtcMs === null || confirmation === "NOT_OPENED" ? null : now - p.openedAtUtcMs,
      model: p.model,
      strategyVersion: p.strategyVersion,
      dataQuality: p.dataQuality,
      pageConfirmation: confirmation,
      pageNumbersNote: `blocked ${p.before.blockedAmount ?? "?"}→${p.afterOpen?.blockedAmount ?? "?"}→${s.blockedAmount ?? "?"}; portfolio ${p.before.portfolioValue ?? "?"}→${s.portfolioValue ?? "?"}; expected +${p.expectedBlockedIncrease}`,
    };
  }
}
