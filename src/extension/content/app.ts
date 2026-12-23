/**
 * Content-script controller (read-only phase). Injected dependencies keep it testable in jsdom.
 *
 * Lifecycle:
 *  - The content script is present on daryagold.com pages so that SPA navigation INTO the
 *    demo mazaneh path is noticed, but it does nothing (no panel, no observer, no messages)
 *    unless the exact URL guard passes.
 *  - On the allowed path: mount one panel, keep it mounted if the site removes it, read the
 *    calibrated fields, verify demo, poll the ounce snapshot from the service worker, evaluate
 *    halt reasons and render.
 *  - Leaving the path: unmount, stop observers, persist state.
 * This module contains no code path that clicks, focuses, types into or submits site controls.
 */
import { realScheduler, type Scheduler } from "../../core/market-data/dedupe";
import { classifyFreshness, type OunceSnapshot } from "../../core/market-data/ounce";
import type { FieldRead, FieldStatus, Freshness, MazanehSample } from "../../core/market-data/types";
import { evaluateHalt, HALT_REASON_FA, type HaltReason } from "../../core/risk/halt";
import { restoreState, transition, type BotState } from "../../core/execution/state";
import { KEYS, type TypedStore } from "../../storage/kv";
import type { EventLevel, EventRecord } from "../../storage/history-db";
import type { ChartData, Request, Response } from "../messages";
import type { LiveAnalysis } from "../../core/analysis/live";
import { Panel, type PanelView } from "../panel/panel";
import { verifyDemo, type DemoVerification } from "./demo-verify";
import { isCalibration, isExtensionOwned, readAccount, readField, selectorFor, EXT_HOST_ID, type AccountSnapshot, type Calibration, type ReadField } from "./page-reader";
import { PriceWatcher } from "./price-watcher";
import { findControlCandidate, findDemoHeading, findReadCandidate, READ_HINTS } from "./hints";
import { CONTROL_FIELDS, CONTROL_STATUS_FA, fingerprintControl, isControlCalibration, readVolume, validateControl, type ControlCalibration, type ControlField, type ControlStatus } from "./controls";
import { RouteWatcher } from "./route-watcher";
import { isAllowedUrl } from "./url-guard";
import { MessageExecRepo, type ExecRepo } from "../../storage/exec-repo";
import { DocStore } from "../../core/execution/doc-store";
import { RiskBook, type RiskView } from "../../core/risk/book";
import { DEFAULT_COST_CONFIG, roundTripCostLines } from "../../core/accounting/costs";
import { SIZING_FA, TPSL_FA, type LimitName } from "../../core/risk/sizing";
import { DAILY_FA } from "../../core/risk/daily";
import type { RiskPanelView } from "../panel/panel";

export interface AppDeps {
  readonly doc: Document;
  readonly win: Window;
  readonly send: (req: Request) => Promise<Response>;
  readonly kv: TypedStore;
  readonly sched?: Scheduler;
  readonly heartbeatMs?: number;
  readonly priceSilenceLimitMs?: number;
  /** Execution document storage; defaults to the service worker's IndexedDB via messages. */
  readonly execRepo?: ExecRepo;
}

interface PersistedBot {
  readonly state: BotState;
  readonly emergencyStop: boolean;
}
const isPersistedBot = (x: unknown): x is PersistedBot =>
  typeof x === "object" && x !== null && typeof (x as PersistedBot).state === "string" && typeof (x as PersistedBot).emergencyStop === "boolean";

interface PersistedLastMazaneh {
  readonly price: number;
  readonly seq: number;
  readonly tsUtcMs: number;
}
const isLastMazaneh = (x: unknown): x is PersistedLastMazaneh =>
  typeof x === "object" && x !== null && typeof (x as PersistedLastMazaneh).price === "number" && typeof (x as PersistedLastMazaneh).seq === "number";

/** Reasons that stop data collection itself (not only new entries). */
const COLLECTION_BLOCKING: ReadonlySet<HaltReason> = new Set<HaltReason>([
  "EMERGENCY_STOP",
  "URL_NOT_ALLOWED",
  "DEMO_NOT_VERIFIED",
  "PRICE_NOT_CALIBRATED",
  "PRICE_DASH",
  "PRICE_INVALID",
  "PRICE_MISSING",
]);

const PICK_GUARD_EVENTS = ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "click", "dblclick", "auxclick"] as const;

const STATE_FA: Readonly<Record<string, string>> = { STOPPED: "متوقف", COLLECTING: "در حال جمع‌آوری داده", HALTED: "متوقف‌شده به‌دلیل خطا" };
const FRESH_FA: Readonly<Record<Freshness, string>> = { FRESH: "تازه", AGING: "رو به کهنگی", STALE: "کهنه", UNKNOWN: "نامشخص", FUTURE: "زمان آینده (خطای ساعت)" };
const FIELD_STATUS_FA: Readonly<Record<FieldStatus, string>> = {
  OK: "معتبر",
  NOT_CALIBRATED: "کالیبره نشده",
  MISSING: "عنصر پیدا نشد",
  AMBIGUOUS: "انتخابگر مبهم است",
  INSIDE_EXTENSION: "عنصر متعلق به افزونه است",
  DASH: "خط تیره — توقف",
  INVALID: "نامعتبر",
};

export class ContentApp {
  readonly sched: Scheduler;
  readonly panel: Panel;
  readonly route: RouteWatcher;
  readonly watcher: PriceWatcher;
  readonly store: DocStore;
  readonly risk: RiskBook;
  riskView: RiskView | null = null;
  calibration: Calibration = {};
  active = false;
  pickingFor: ReadField | ControlField | null = null;
  controls: ControlCalibration = {};
  controlStatus: Partial<Record<ControlField, ControlStatus>> = {};
  volume: number | null = null;
  storageOk = true;
  haltReasons: HaltReason[] = [];
  demo: DemoVerification = { verified: false, reason: "NO_DEMO_SIGN", evidence: null };
  account: AccountSnapshot | null = null;
  lastRead: FieldRead | null = null;
  ounce: OunceSnapshot | null = null;
  samplesThisSession = 0;
  chart: ChartData | null = null;
  analysis: LiveAnalysis | null = null;
  spread: FieldRead | null = null;
  private lastAnalysisAt = Number.NEGATIVE_INFINITY;
  readonly events: { tsUtcMs: number; level: EventLevel; text: string }[] = [];
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private hostGuard: MutationObserver | null = null;
  private readonly heartbeatMs: number;
  private readonly priceSilenceLimitMs: number;
  /** While picking, swallow every pointer/mouse/touch event at the window capture phase (the first listener on the path) so a picked buy/sell button can never trigger the site. */
  private readonly onPickGuard = (e: Event) => {
    if (!this.pickingFor) return;
    const t = e.target && (e.target as Node).nodeType === 1 ? (e.target as Element) : null;
    if (t && isExtensionOwned(t)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === "click") this.handlePickClick(e as MouseEvent);
  };
  private readonly onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && this.pickingFor) {
      this.pickingFor = null;
      this.renderNow();
    }
  };

  get state(): BotState {
    return this.store.doc.machine.state;
  }
  get emergencyStop(): boolean {
    return this.store.doc.machine.emergencyStop;
  }

  /** Round-trip cost (lines) used for the risk view: the analysis value when available, else the configured/displayed-spread model. */
  costLines(): number {
    if (this.analysis) return this.analysis.decision.costLines;
    const sp = this.spread && this.spread.status === "OK" ? this.spread.value : null;
    return roundTripCostLines("THEORETICAL", DEFAULT_COST_CONFIG, sp);
  }

  constructor(private readonly deps: AppDeps) {
    this.sched = deps.sched ?? realScheduler;
    this.heartbeatMs = deps.heartbeatMs ?? 5000;
    this.priceSilenceLimitMs = deps.priceSilenceLimitMs ?? 120_000;
    this.store = new DocStore(deps.execRepo ?? new MessageExecRepo(deps.send), () => this.sched.now());
    this.risk = new RiskBook(this.store, () => this.sched.now(), (l, c, t) => this.log(l, c, t));
    this.panel = new Panel(deps.doc, {
      onStart: () => void this.start(),
      onStop: () => void this.stop(),
      onEmergency: () => void this.emergency(),
      onPick: (f) => this.beginPick(f),
      onSuggest: () => void this.applyHints(),
      onProfile: (id) => void this.risk.setProfile(id).then(() => this.renderNow()),
      onDailyReset: () => void this.risk.dailyReset().then(() => this.renderNow()),
      onAckTpSl: () => void this.risk.acknowledgeTpSlOverride(this.costLines()).then(() => this.renderNow()),
      onClearTpSl: () => void this.risk.clearTpSlOverride().then(() => this.renderNow()),
      onSettings: (patch) => void this.risk.updateSettings(patch, "فرم تنظیمات").then(() => this.renderNow()),
    });
    this.route = new RouteWatcher(deps.win, (href) => void this.onRoute(href));
    this.watcher = new PriceWatcher(deps.doc, () => this.calibration.mazanehPrice, {
      onRead: (r) => {
        this.lastRead = r;
      },
      onSample: (s) => void this.recordSample(s),
    }, this.sched);
  }

  async init(): Promise<void> {
    try {
      const cal = await this.deps.kv.read(KEYS.calibration, isCalibration);
      if (cal) this.calibration = cal;
      const ctl = await this.deps.kv.read(KEYS.controls, isControlCalibration);
      if (ctl) this.controls = ctl;
      const legacy = await this.deps.kv.read(KEYS.botState, isPersistedBot);
      const loaded = await this.store.load(legacy);
      if (loaded.fromLegacy) this.log("info", "MIGRATE", "وضعیت ربات از نسخهٔ قبلی به پایگاه دادهٔ IndexedDB منتقل شد.");
      const restored = restoreState(loaded.doc.machine.state);
      await this.store.update((d) => ({ ...d, machine: { ...d.machine, state: restored.state } }));
      if (restored.recovered) this.log("warn", "RESTORED", "وضعیت پس از تازه‌سازی بازیابی شد؛ پایش تا بررسی دوبارهٔ صفحه متوقف است.");
      const last = await this.deps.kv.read(KEYS.lastMazaneh, isLastMazaneh);
      if (last) this.watcher.dedupe.restore(last.price, last.seq);
    } catch {
      this.storageOk = false;
    }
    this.route.start();
    await this.onRoute(this.deps.win.location.href);
  }

  private async onRoute(href: string): Promise<void> {
    if (isAllowedUrl(href)) {
      if (!this.active) this.activate();
    } else if (this.active) {
      await this.deactivate();
    }
  }

  private activate(): void {
    this.active = true;
    this.panel.mount();
    const MO = (this.deps.win as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver;
    const guard = new MO(() => {
      if (this.active && !this.panel.isMounted) {
        this.panel.mount();
        this.log("warn", "PANEL_REMOUNT", "پنل توسط صفحه حذف شده بود و دوباره (بدون نسخهٔ تکراری) نصب شد.");
      }
      if (this.deps.doc.querySelectorAll(`#${EXT_HOST_ID}`).length > 1) this.panel.mount();
    });
    guard.observe(this.deps.doc.documentElement, { childList: true, subtree: true });
    this.hostGuard = guard;
    this.deps.doc.addEventListener("keydown", this.onKey, true);
    for (const t of PICK_GUARD_EVENTS) this.deps.win.addEventListener(t, this.onPickGuard, true);
    if (this.state === "COLLECTING") this.watcher.start();
    this.heartbeat = setInterval(() => void this.tick(), this.heartbeatMs);
    this.log("info", "ACTIVATE", "صفحهٔ بازار دموی مظنه تشخیص داده شد.");
    this.renderNow();
    void this.tick();
  }

  private async deactivate(): Promise<void> {
    this.active = false;
    this.watcher.stop();
    this.hostGuard?.disconnect();
    this.hostGuard = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.deps.doc.removeEventListener("keydown", this.onKey, true);
    for (const t of PICK_GUARD_EVENTS) this.deps.win.removeEventListener(t, this.onPickGuard, true);
    this.pickingFor = null;
    this.panel.unmount();
    if (this.state === "COLLECTING") await this.setState("HALTED");
  }

  async tick(): Promise<void> {
    if (!this.active) return;
    const href = this.deps.win.location.href;
    const now = this.sched.now();
    // Slow heartbeat read in addition to mutations, so a frozen page is detected as silence.
    if (this.state !== "STOPPED") this.watcher.readNow();
    else this.lastRead = readField(this.deps.doc, this.calibration.mazanehPrice);
    this.demo = verifyDemo(this.deps.doc, href, this.calibration.demoIndicator);
    this.account = readAccount(this.deps.doc, this.calibration);
    this.revalidateControls();
    try {
      const r = await this.deps.send({ type: "GET_OUNCE" });
      if (r.ok && "ounce" in r) this.ounce = r.ounce;
      else if (!r.ok) this.log("warn", "OUNCE_MSG", `دریافت اونس از سرویس‌ورکر ناموفق: ${r.error}`);
    } catch (e) {
      this.storageOk = false;
      this.log("error", "SW_UNREACHABLE", `ارتباط با سرویس‌ورکر قطع است: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.spread = readField(this.deps.doc, this.calibration.spread);
    if (now - this.lastAnalysisAt >= 30_000) {
      this.lastAnalysisAt = now;
      await this.refreshAnalysis();
    }
    await this.risk.tickClock();
    if (this.store.storageError) this.storageOk = false;
    const num = (r: FieldRead) => (r.status === "OK" ? r.value : null);
    this.riskView = this.risk.view(
      { totalBalance: num(this.account.totalBalance), portfolioValue: num(this.account.portfolioValue), blockedAmount: num(this.account.blockedAmount), margin: num(this.account.margin) },
      this.costLines(),
      DEFAULT_COST_CONFIG.tomanPerLinePerVolume,
    );
    const ounceFreshness = classifyFreshness(this.ounce?.quote ?? null, now);
    const acc = this.account;
    this.haltReasons = evaluateHalt({
      urlOk: isAllowedUrl(href),
      demoVerified: this.demo.verified,
      priceStatus: this.lastRead?.status ?? "NOT_CALIBRATED",
      accountStatuses: [acc.portfolioValue.status, acc.blockedAmount.status, acc.margin.status],
      ounceFreshness,
      msSincePriceSeen: this.watcher.lastValidAtUtcMs === null ? null : now - this.watcher.lastValidAtUtcMs,
      priceSilenceLimitMs: this.priceSilenceLimitMs,
      storageOk: this.storageOk,
      emergencyStop: this.emergencyStop,
    });
    const blocking = this.haltReasons.some((r) => COLLECTION_BLOCKING.has(r));
    if (this.state === "COLLECTING" && blocking) {
      await this.setState("HALTED");
      this.watcher.stop();
      this.log("error", "HALT", `جمع‌آوری متوقف شد: ${this.haltReasons.filter((r) => COLLECTION_BLOCKING.has(r)).map((r) => HALT_REASON_FA[r]).join("، ")}`);
    }
    this.renderNow();
  }

  /** Chart + analysis from REAL logged data in the service worker (never fixtures). */
  async refreshAnalysis(): Promise<void> {
    const v = (r: FieldRead | undefined | null) => (r && r.status === "OK" ? r.value : null);
    try {
      const c = await this.deps.send({ type: "GET_CHART", windowMs: 2 * 3600_000 });
      if (c.ok && "chart" in c) this.chart = c.chart;
      const a = await this.deps.send({
        type: "GET_ANALYSIS",
        account: { portfolioValue: v(this.account?.portfolioValue), blockedAmount: v(this.account?.blockedAmount), margin: v(this.account?.margin), volume: this.volume, displayedSpreadLines: v(this.spread) },
      });
      if (a.ok && "analysis" in a) this.analysis = a.analysis;
    } catch {
      // Analysis is advisory; failure leaves values «نامشخص».
    }
  }

  async start(): Promise<void> {
    if (!this.active) return;
    if (!(await this.store.update((d) => ({ ...d, machine: { ...d.machine, emergencyStop: false } })))) {
      this.log("error", "STORAGE", "ذخیرهٔ وضعیت ناموفق بود؛ پایش شروع نشد.");
      return;
    }
    const t = transition(this.state, "COLLECTING");
    if (!t.ok) {
      this.log("warn", "TRANSITION", t.reason);
      return;
    }
    await this.setState("COLLECTING");
    this.watcher.start();
    this.log("info", "START", "پایش فقط‌خواندنی شروع شد.");
    await this.tick();
  }

  async stop(): Promise<void> {
    this.watcher.stop();
    await this.setState("STOPPED");
    this.log("info", "STOP", "پایش متوقف شد.");
    this.renderNow();
  }

  /** In the read-only phase there is no position to close; the stop is persisted and blocks restart until the user presses Start. */
  async emergency(): Promise<void> {
    if (!(await this.store.update((d) => ({ ...d, machine: { ...d.machine, emergencyStop: true } })))) this.storageOk = false;
    this.watcher.stop();
    await this.setState(this.state === "STOPPED" ? "STOPPED" : "HALTED");
    this.log("error", "EMERGENCY", "توقف اضطراری فعال شد. هیچ موقعیتی توسط این نسخه باز نمی‌شود.");
    this.renderNow();
  }

  private async setState(s: BotState): Promise<void> {
    if (s !== this.state) {
      const t = transition(this.state, s);
      if (!t.ok) {
        this.log("error", "TRANSITION", t.reason);
        return;
      }
    }
    if (!(await this.store.update((d) => ({ ...d, machine: { ...d.machine, state: s } })))) this.storageOk = false;
  }

  private async recordSample(s: MazanehSample): Promise<void> {
    if (this.state !== "COLLECTING") return;
    this.samplesThisSession += 1;
    try {
      await this.deps.kv.write<PersistedLastMazaneh>(KEYS.lastMazaneh, { price: s.price, seq: s.seq, tsUtcMs: s.tsUtcMs });
      const r = await this.deps.send({ type: "RECORD_MAZANEH", sample: s });
      if (!r.ok) throw new Error(r.error);
    } catch {
      this.storageOk = false;
    }
  }

  /** Re-validates stored control fingerprints against the current DOM (status only, nothing is acted on). */
  revalidateControls(): void {
    const prev = this.controlStatus;
    const next: Partial<Record<ControlField, ControlStatus>> = {};
    for (const f of CONTROL_FIELDS) next[f] = validateControl(this.deps.doc, f, this.controls[f]);
    for (const f of CONTROL_FIELDS) {
      const was = prev[f];
      const now = next[f] as ControlStatus;
      if (was !== undefined && was !== now && this.controls[f] && f !== "tradeCloseButton")
        this.log(now === "OK" ? "info" : "warn", "CONTROL_REVALIDATE", `اعتبارسنجی دوبارهٔ ${f}: ${CONTROL_STATUS_FA[now]}`);
    }
    this.controlStatus = next;
    this.volume = readVolume(this.deps.doc, this.controls.volumeInput);
  }

  /**
   * User-pressed «پیشنهاد خودکار»: proposes candidates from the text labels seen on the real page
   * and stores only those that validate now. The trade-row close button is never suggested.
   */
  async applyHints(): Promise<void> {
    const cal: Calibration = { ...this.calibration };
    const ctl: ControlCalibration = { ...this.controls };
    const done: string[] = [];
    const failed: string[] = [];
    for (const f of Object.keys(READ_HINTS) as ReadField[]) {
      const c = findReadCandidate(this.deps.doc, f);
      const r = c.ok ? readField(this.deps.doc, c.selector) : null;
      if (c.ok && r && (r.status === "OK" || r.status === "DASH")) {
        cal[f] = c.selector;
        done.push(f);
      } else failed.push(`${f}(${c.ok ? r?.status : c.reason})`);
    }
    const h = findDemoHeading(this.deps.doc);
    if (h) {
      const sel = selectorFor(h);
      if (verifyDemo(this.deps.doc, this.deps.win.location.href, sel).verified) {
        cal.demoIndicator = sel;
        done.push("demoIndicator");
      } else failed.push("demoIndicator");
    } else failed.push("demoIndicator(LABEL_NOT_FOUND)");
    for (const f of ["buyButton", "sellButton", "volumeInput"] as const) {
      const c = findControlCandidate(this.deps.doc, f);
      const el = c.ok ? this.deps.doc.querySelector(c.selector) : null;
      const fp = el ? fingerprintControl(f, el, this.sched.now()) : null;
      if (fp && fp.ok) {
        ctl[f] = fp.fp;
        done.push(f);
      } else failed.push(`${f}(${c.ok ? (fp && !fp.ok ? fp.status : "MISSING") : c.reason})`);
    }
    this.calibration = cal;
    this.controls = ctl;
    try {
      await this.deps.kv.write(KEYS.calibration, this.calibration);
      await this.deps.kv.write(KEYS.controls, this.controls);
    } catch {
      this.storageOk = false;
    }
    this.log(failed.length ? "warn" : "info", "CALIBRATE_HINTS", `پیشنهاد خودکار: پذیرفته ${done.length} (${done.join("، ")})${failed.length ? ` — ناموفق: ${failed.join("، ")}` : ""}. دکمهٔ بستن معامله باید دستی و هنگام وجود معاملهٔ باز کالیبره شود.`);
    await this.tick();
  }

  private beginPick(f: ReadField | ControlField): void {
    this.pickingFor = f;
    this.renderNow();
  }

  private handlePickClick(e: MouseEvent): void {
    const field = this.pickingFor;
    if (!field) return;
    const target = e.target && (e.target as Node).nodeType === 1 ? (e.target as Element) : null;
    if (!target || isExtensionOwned(target)) return;
    // Swallow the click so it never reaches the site during calibration.
    e.preventDefault();
    e.stopImmediatePropagation();
    if ((CONTROL_FIELDS as readonly string[]).includes(field)) {
      const cf = field as ControlField;
      const r = fingerprintControl(cf, target, this.sched.now());
      if (!r.ok) {
        this.log("warn", "CALIBRATE_REJECT", `انتخاب ${cf} رد شد: ${CONTROL_STATUS_FA[r.status]}`);
        return;
      }
      this.controls = { ...this.controls, [cf]: r.fp };
      this.pickingFor = null;
      this.deps.kv.write(KEYS.controls, this.controls).catch(() => {
        this.storageOk = false;
      });
      this.log("info", "CALIBRATED", `عنصر کنترلی فقط ذخیره شد (کلیک نمی‌شود): ${cf} → ${r.fp.selector}`);
      void this.tick();
      return;
    }
    const rf = field as ReadField;
    const selector = selectorFor(target);
    if (rf === "demoIndicator") {
      const v = verifyDemo(this.deps.doc, this.deps.win.location.href, selector);
      if (!v.verified) {
        this.log("warn", "CALIBRATE_REJECT", `عنصر انتخاب‌شده نشانهٔ دمو معتبر نیست (${v.reason}).`);
        return;
      }
    } else {
      const r = readField(this.deps.doc, selector);
      if (r.status !== "OK" && r.status !== "DASH") {
        this.log("warn", "CALIBRATE_REJECT", `انتخاب رد شد: ${FIELD_STATUS_FA[r.status]} (${selector})`);
        return;
      }
    }
    this.calibration = { ...this.calibration, [rf]: selector };
    this.pickingFor = null;
    this.deps.kv.write(KEYS.calibration, this.calibration).catch(() => {
      this.storageOk = false;
    });
    this.log("info", "CALIBRATED", `کالیبراسیون ذخیره شد: ${field} → ${selector}`);
    void this.tick();
  }

  /** Stops every observer/timer (used on unload and in tests). */
  async dispose(): Promise<void> {
    this.route.stop();
    if (this.active) await this.deactivate();
  }

  log(level: EventLevel, code: string, text: string): void {
    const ts = this.sched.now();
    this.events.unshift({ tsUtcMs: ts, level, text });
    if (this.events.length > 50) this.events.length = 50;
    const event: EventRecord = { tsUtcMs: ts, level, code, message: text };
    if (this.active) this.deps.send({ type: "RECORD_EVENT", event }).catch(() => undefined);
  }

  view(): PanelView {
    const now = this.sched.now();
    const q = this.ounce?.quote ?? null;
    const fr = classifyFreshness(q, now);
    const v = (r: FieldRead | undefined) => (r && r.status === "OK" ? r.value : null);
    const entryReasons = this.haltReasons.map((r) => HALT_REASON_FA[r]);
    return {
      botStateFa: STATE_FA[this.state] ?? this.state,
      halted: this.haltReasons.length > 0,
      haltReasonsFa: entryReasons.length ? [`ورود جدید ممنوع:`, ...entryReasons] : [],
      demo: { verified: this.demo.verified, evidence: this.demo.evidence },
      mazaneh: {
        value: this.lastRead?.status === "OK" ? this.lastRead.value : null,
        statusFa: FIELD_STATUS_FA[this.lastRead?.status ?? "NOT_CALIBRATED"],
        ageSec: this.watcher.lastValidAtUtcMs === null ? null : Math.round((now - this.watcher.lastValidAtUtcMs) / 1000),
      },
      ounce: {
        value: q?.price ?? null,
        source: q?.sourceName ?? "gold-api.com (free, ~30s)",
        updatedAtLocal: q?.updatedAtUtcMs != null ? new Date(q.updatedAtUtcMs).toLocaleTimeString("fa-IR") : null,
        ageSec: q?.updatedAtUtcMs != null ? Math.round((now - q.updatedAtUtcMs) / 1000) : null,
        freshnessFa: FRESH_FA[fr],
        error: this.ounce?.lastError ?? null,
      },
      account: {
        totalBalance: v(this.account?.totalBalance),
        portfolioValue: v(this.account?.portfolioValue),
        blockedAmount: v(this.account?.blockedAmount),
        margin: v(this.account?.margin),
      },
      calibration: Object.fromEntries(Object.entries(this.calibration).map(([k, s]) => [k, !!s])),
      controls: Object.fromEntries(CONTROL_FIELDS.map((f) => [f, CONTROL_STATUS_FA[this.controlStatus[f] ?? "NOT_CALIBRATED"]])) as Record<ControlField, string>,
      volume: this.volume,
      spread: v(this.spread ?? undefined),
      chart: this.chart,
      analysis: this.analysis,
      risk: this.riskPanel(),
      pickingFor: this.pickingFor,
      samplesRecorded: this.samplesThisSession,
      events: this.events.slice(0, 30).map((e) => ({ time: new Date(e.tsUtcMs).toLocaleTimeString("fa-IR"), level: e.level, text: e.text })),
    };
  }

  riskPanel(): RiskPanelView | null {
    const r = this.riskView;
    if (!r) return null;
    const LIMIT_FA: Record<LimitName, string> = { RiskBasedVolume: "ریسک", PortfolioMarginLimit: "وجه تضمین پرتفو", MaxPositionLimit: "سقف حجم/مواجهه", DailyRiskLimit: "ریسک روزانه" };
    const lineValue = readField(this.deps.doc, this.calibration.lineValue);
    return {
      profileId: r.profile.id,
      usableCapital: r.sizing.usableCapitalToman,
      allowedVolume: r.sizing.volume,
      volumeMode: r.settings.volumeMode,
      bindingFa: r.sizing.binding ? LIMIT_FA[r.sizing.binding] : null,
      limits: (Object.keys(LIMIT_FA) as LimitName[]).map((k) => ({ name: LIMIT_FA[k], value: r.sizing.limits ? r.sizing.limits[k] : null })),
      sizingFa: r.sizing.failures.map((f) => SIZING_FA[f]),
      tpslStatus: r.tpsl.status,
      tpslFa: r.tpsl.issues.map((i) => TPSL_FA[i]),
      overrideActive: r.settings.tpSlOverride !== null,
      tp: r.tpForVolume ?? r.profile.takeProfitToman,
      sl: r.slForVolume ?? r.profile.stopLossToman,
      cost: r.costForVolume ?? r.tpsl.costTomanPerVolume,
      costPerVolume: r.tpsl.costTomanPerVolume,
      dailyPnl: r.ledger.realizedActualPnlToman,
      demoExecutions: r.ledger.demoExecutions,
      dailyTradeCap: r.settings.dailyTradeCap,
      dryRunEntries: r.ledger.dryRunEntries,
      remainingDailyLoss: r.remainingDailyLossToman,
      dailyBlocksFa: r.daily.map((x) => DAILY_FA[x]),
      tradingDay: r.ledger.tradingDay,
      timeZone: r.settings.tradingDayTimeZone,
      marginConfirmed: r.settings.marginIsPerUnitConfirmed,
      pageLineValue: lineValue.status === "OK" ? lineValue.value : null,
      settings: r.settings,
    };
  }

  renderNow(): void {
    if (this.active) this.panel.render(this.view());
  }
}
