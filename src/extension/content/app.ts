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
 * This module never clicks, focuses, types into or submits site controls itself. The only path
 * that acts on the page is the DomPageActuator, which the engine calls after its gate and which
 * re-checks every condition before its single click (spec §4, §12–§14).
 */
import { realScheduler, type Scheduler } from "../../core/market-data/dedupe";
import { classifyFreshness, type OunceSnapshot } from "../../core/market-data/ounce";
import type { FieldRead, FieldStatus, Freshness, MazanehSample } from "../../core/market-data/types";
import { evaluateHalt, HALT_REASON_FA, type HaltReason } from "../../core/risk/halt";
import { POSITION_STATES, type BotState } from "../../core/execution/state";
import { TradeEngine } from "../../core/execution/engine";
import type { EntryRequest } from "../../core/execution/actuator";
import { DomPageActuator } from "./dom-actuator";
import { CopierController } from "./copier";
import type { CopierMsg } from "../../core/copier/state";
import { hiResNow } from "../../core/copier/protocol";
import { fingerprintTradeClose, isTradeCloseCalibration, tradeCloseCalibrationStatus, TRADE_CLOSE_STATUS_FA, type TradeCloseCalibration } from "./open-trades";
import { GATE_FA, HALT_CAUSE_FA, type EntrySignal, type PageSnapshot } from "../../core/execution/gate";
import type { PickField, PositionPanelView } from "../panel/panel";
import { KEYS, type TypedStore } from "../../storage/kv";
import type { EventLevel, EventRecord } from "../../storage/history-db";
import type { ChartData, Request, Response } from "../messages";
import type { LiveAnalysis } from "../../core/analysis/live";
import type { FeedsPublicStatus } from "../background/feeds";
import { Panel, type PanelView } from "../panel/panel";
import { DEMO_REASON_FA, type DemoVerification } from "./demo-verify";
import { parseOrderBook, readOrderCard, readPortfolioType, ORDER_TAB_FA, PORTFOLIO_TYPE_FA, type ObservedOrderBook } from "./observed-page";
import { isCalibration, isExtensionOwned, readAccount, readField, selectorFor, hostIdFor, otherDgPanels, dgPanelVersionFa, EXT_HOST_ID, type AccountSnapshot, type Calibration, type ReadField } from "./page-reader";
import { PriceWatcher } from "./price-watcher";
import { findControlCandidate, findDemoHeading, findReadCandidate, READ_HINTS } from "./hints";
import { CONTROL_FIELDS, CONTROL_STATUS_FA, fingerprintControl, isControlCalibration, readVolume, stripLegacyControls, validateControl, type ControlCalibration, type ControlField, type ControlStatus } from "./controls";
import { RouteWatcher } from "./route-watcher";
import { checkUrl } from "./url-guard";
import { DARYAGOLD_ADAPTER } from "../../sites/daryagold-adapter";
import type { SiteAdapter } from "../../sites/site-adapter";
import { MessageExecRepo, type ExecRepo } from "../../storage/exec-repo";
import { DocStore } from "../../core/execution/doc-store";
import { RiskBook, type RiskView } from "../../core/risk/book";
import { DEFAULT_COST_CONFIG, roundTripCostLines } from "../../core/accounting/costs";
import { SIZING_FA, TPSL_FA, type LimitName } from "../../core/risk/sizing";
import { DAILY_FA } from "../../core/risk/daily";
import type { RiskPanelView } from "../panel/panel";
import { CANCEL_FA, SignalTracker, type TrackedSignal } from "../../core/strategy/signal-tracker";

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
  /**
   * TEST-ONLY signal source, injected solely by the E2E build entry (e2e/entry/content-e2e.ts) that
   * runs against the LOCAL FIXTURE page. The production entry (main.ts) never passes it (safety
   * test), so production signals come only from the real-data analysis.
   */
  readonly testSignalSource?: () => EntrySignal | null;
  /** 1.2: the site adapter (this controller is the DaryaGold demo-mazaneh adapter's; default). */
  readonly adapter?: SiteAdapter;
  /** 1.3 TRADE COPIER: messages to the service worker's copier link (absent ⇒ no copier on this page). */
  readonly copierSend?: (m: CopierMsg) => Promise<unknown>;
  /**
   * 1.3.1: per-instance key (version + extension id + random token) → the panel host id. Absent in unit
   * tests (default id). Two builds never share an id, so no build ever removes another build's panel.
   */
  readonly instanceKey?: string;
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

/** 1.3.1: upper bound of panel re-attachments per activation (no unbounded fight with a page or another extension). */
const MAX_PANEL_REMOUNTS = 200;
const PICK_GUARD_EVENTS = ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "click", "dblclick", "auxclick"] as const;

const STATE_FA: Readonly<Record<BotState, string>> = {
  STOPPED: "متوقف",
  COLLECTING: "در حال جمع‌آوری داده",
  DRY_RUN: "اجرای خشک (بدون کلیک)",
  ARMED_DEMO: "دموی فعال (اجرای خودکار فقط با برقراری همهٔ شرط‌ها)",
  ENTRY_PENDING: "درخواست ورود در جریان",
  OPEN_PENDING_CONFIRMATION: "در انتظار تأیید بازشدن از روی صفحه",
  OPEN: "موقعیت باز (تأییدشده با مبلغ مسدود)",
  CLOSE_PENDING: "درخواست بستن — هنوز بسته نشده",
  CLOSED_PENDING_CONFIRMATION: "در انتظار تأیید بسته‌شدن (مسدود = ۰)",
  UNKNOWN: "نامشخص",
  HALTED: "متوقف‌شده به‌دلیل خطا یا توقف اضطراری",
  RECOVERY_REQUIRED: "نیازمند بازیابی از روی صفحه",
};
/** States in which the price watcher runs (collection, dry run, armed, and every position state for monitoring). */
const WATCH_STATES: ReadonlySet<BotState> = new Set<BotState>(["COLLECTING", "DRY_RUN", "ARMED_DEMO", ...POSITION_STATES]);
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
  readonly engine: TradeEngine;
  riskView: RiskView | null = null;
  calibration: Calibration = {};
  active = false;
  pickingFor: PickField | null = null;
  controls: ControlCalibration = {};
  tradeClose: TradeCloseCalibration | null = null;
  readonly actuator: DomPageActuator;
  /** 1.3 TRADE COPIER controller (leader: observe only; follower: copies through the gated actuator). */
  readonly copier: CopierController | null;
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
  /** 1.2.1: OBSERVED order book («سفارش ها»); display + logging only, never a cost or an executable quote. */
  orderBook: ObservedOrderBook | null = null;
  private lastLoggedBookWidth: number | null = null;
  private lastChartAt = Number.NEGATIVE_INFINITY;
  /** 1.1: event-driven signal lifecycle (no cached 30/60 s decision can authorise an entry). */
  readonly tracker = new SignalTracker();
  private evalInFlight: Promise<void> | null = null;
  private evalAgain = false;
  private lastCancelLogged: string | null = null;
  /** Observation time of the last effective mazaneh change. */
  lastDaryaChangeAtUtcMs: number | null = null;
  /** Evaluations requested by effective input changes (diagnostics/tests). */
  evaluations = 0;
  /** 1.1: real-time source / FX status from the service worker. */
  feeds: FeedsPublicStatus | null = null;
  /** 1 s local pull of the SW's latest real-time event while a feed is LIVE (local IPC, not network polling). */
  private fastOunce: ReturnType<typeof setInterval> | null = null;
  readonly events: { tsUtcMs: number; level: EventLevel; text: string }[] = [];
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private hostGuard: MutationObserver | null = null;
  /** 1.3.1: re-attachments of this instance's panel host (bounded: a page or extension fighting it cannot loop). */
  private remounts = 0;
  /** 1.3.1: last seen conflict text (another DaryaGold-bot build's panel on this page), for change logging. */
  private lastConflict: string | null = null;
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

  /** 1.3: the latency-bot machine is idle (not armed, no position) — the copier and the bot never act together. */
  strategyIdle(): boolean {
    const m = this.store.doc.machine;
    return (m.state === "STOPPED" || m.state === "COLLECTING" || m.state === "DRY_RUN") && m.armedAtUtcMs === null && m.position === null;
  }

  /** Round-trip cost (lines) used for the risk view: the analysis value when available, else the configured/displayed-spread model. */
  costLines(): number {
    if (this.analysis) return this.analysis.decision.costLines;
    const sp = this.spread && this.spread.status === "OK" ? this.spread.value : null;
    return roundTripCostLines("THEORETICAL", DEFAULT_COST_CONFIG, sp);
  }

  /** 1.2: DaryaGold demo-mazaneh adapter (the only built-in adapter with GATED_DEMO capability). */
  readonly adapter: SiteAdapter;

  constructor(private readonly deps: AppDeps) {
    this.adapter = deps.adapter ?? DARYAGOLD_ADAPTER;
    this.sched = deps.sched ?? realScheduler;
    this.heartbeatMs = deps.heartbeatMs ?? 5000;
    this.priceSilenceLimitMs = deps.priceSilenceLimitMs ?? 120_000;
    this.store = new DocStore(deps.execRepo ?? new MessageExecRepo(deps.send), () => this.sched.now());
    this.risk = new RiskBook(this.store, () => this.sched.now(), (l, c, t) => this.log(l, c, t));
    // Phase 7: the demo click executor. It acts only after its own re-check of every gate (see dom-actuator.ts).
    this.actuator = new DomPageActuator({
      doc: deps.doc,
      win: deps.win,
      now: () => this.sched.now(),
      machine: () => this.store.doc.machine,
      settings: () => this.store.doc.settings,
      controls: () => this.controls,
      tradeClose: () => this.tradeClose,
      demoIndicator: () => this.calibration.demoIndicator,
      freshEntryGate: (req) => this.freshEntryGate(req),
      pageTpSlLevels: (req) => this.pageTpSlLevels(req),
      log: (l, c, t) => this.log(l, c, t),
      copierTpSlConfirmed: () => this.copier?.config.tpSlMeaningConfirmed === true,
      strategyIdle: () => this.strategyIdle(),
      conflict: () => this.conflictFa(),
    });
    this.copier = deps.copierSend
      ? new CopierController({
          doc: deps.doc,
          win: deps.win,
          kv: deps.kv,
          send: deps.copierSend,
          actuator: this.actuator,
          strategyIdle: () => this.strategyIdle(),
          now: hiResNow,
          log: (l, c, t) => this.log(l, c, t),
        })
      : null;
    this.engine = new TradeEngine({ store: this.store, risk: this.risk, actuator: this.actuator, now: () => this.sched.now(), log: (l, c, t) => this.log(l, c, t), priceSilenceLimitMs: this.priceSilenceLimitMs, strategyVersion: "latency-1.1.0-dev" });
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
      onDryRun: () => void this.dryRun(),
      onArm: (ack) => void this.engine.arm(ack).then(() => this.renderNow()),
      onDisarm: () => void this.engine.disarm().then(() => this.renderNow()),
      onRecheckOpen: () => void this.recheck(),
      onRecheck: () => void this.recheck(),
      onCloseRetry: () => void this.closeRetry(),
      onSettings: (patch) => void this.risk.updateSettings(patch, "فرم تنظیمات").then(() => this.renderNow()),
    }, deps.instanceKey ? hostIdFor(deps.instanceKey) : EXT_HOST_ID);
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
      if (ctl) {
        const { controls, dropped } = stripLegacyControls(ctl);
        this.controls = controls;
        if (dropped.length) {
          await this.deps.kv.write(KEYS.controls, this.controls);
          this.log("warn", "MIGRATE", "کالیبراسیون قدیمی «بستن معامله» با قواعد نسخهٔ 1.0 معتبر نیست و حذف شد؛ آن را داخل ردیف «معاملات باز» دوباره کالیبره کنید.");
        }
      }
      const tc = await this.deps.kv.read(KEYS.tradeClose, isTradeCloseCalibration);
      if (tc) this.tradeClose = tc;
      const legacy = await this.deps.kv.read(KEYS.botState, isPersistedBot);
      const loaded = await this.store.load(legacy);
      if (loaded.fromLegacy) this.log("info", "MIGRATE", "وضعیت ربات از نسخهٔ قبلی به پایگاه دادهٔ IndexedDB منتقل شد.");
      await this.engine.restore();
      const last = await this.deps.kv.read(KEYS.lastMazaneh, isLastMazaneh);
      if (last) this.watcher.dedupe.restore(last.price, last.seq);
    } catch {
      this.storageOk = false;
    }
    this.route.start();
    await this.onRoute(this.deps.win.location.href);
    // 1.3 TRADE COPIER: only on the exact demo mazaneh page (the follower actuator re-checks the URL anyway).
    if (this.copier && this.adapter.matchesUrl(this.deps.win.location.href)) {
      try {
        await this.copier.init();
      } catch {
        this.log("error", "COPIER_INIT", "راه‌اندازی کپی معامله ناموفق بود؛ کپی در این صفحه غیرفعال است.");
      }
    }
  }

  private async onRoute(href: string): Promise<void> {
    if (this.adapter.matchesUrl(href)) {
      if (!this.active) this.activate();
    } else if (this.active) {
      await this.deactivate();
    }
  }

  private activate(): void {
    this.active = true;
    this.remounts = 0;
    this.panel.mount();
    const MO = (this.deps.win as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver;
    // 1.3.1: the guard re-attaches only THIS instance's host (bounded) and never removes another build's
    // panel; another build's panel switches this build to observe-only with a visible warning.
    const guard = new MO(() => {
      if (this.active && !this.panel.isMounted && this.remounts < MAX_PANEL_REMOUNTS) {
        this.remounts += 1;
        this.panel.mount();
        this.log("warn", "PANEL_REMOUNT", "پنل توسط صفحه حذف شده بود و دوباره (بدون نسخهٔ تکراری) نصب شد.");
      }
      this.checkConflict();
    });
    guard.observe(this.deps.doc.documentElement, { childList: true, subtree: true });
    this.hostGuard = guard;
    this.checkConflict();
    this.deps.doc.addEventListener("keydown", this.onKey, true);
    for (const t of PICK_GUARD_EVENTS) this.deps.win.addEventListener(t, this.onPickGuard, true);
    if (WATCH_STATES.has(this.state)) this.watcher.start();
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
    this.lastConflict = null;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    if (this.fastOunce) clearInterval(this.fastOunce);
    this.fastOunce = null;
    this.deps.doc.removeEventListener("keydown", this.onKey, true);
    for (const t of PICK_GUARD_EVENTS) this.deps.win.removeEventListener(t, this.onPickGuard, true);
    this.pickingFor = null;
    this.panel.unmount();
    await this.engine.onLeavePage();
  }

  async tick(): Promise<void> {
    if (!this.active) return;
    const href = this.deps.win.location.href;
    const now = this.sched.now();
    // Slow heartbeat read in addition to mutations, so a frozen page is detected as silence.
    if (this.state !== "STOPPED" && this.state !== "HALTED") this.watcher.readNow();
    else this.lastRead = readField(this.deps.doc, this.calibration.mazanehPrice);
    this.demo = this.adapter.verifyDemo(this.deps.doc, href, this.calibration.demoIndicator);
    this.account = readAccount(this.deps.doc, this.calibration);
    this.revalidateControls();
    await this.pullOunce();
    await this.pullFeeds();
    this.spread = readField(this.deps.doc, this.calibration.spread);
    this.observeOrderBook();
    // Chart is display-only and may refresh slowly; the DECISION is re-evaluated on every effective
    // input change (pullOunce / recordSample → requestEvaluation), never on a 30 s timer.
    if (now - this.lastChartAt >= 30_000) {
      this.lastChartAt = now;
      await this.refreshChart();
    }
    if (this.analysis === null) this.requestEvaluation();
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
      urlOk: this.adapter.matchesUrl(href),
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
    if ((this.state === "COLLECTING" || this.state === "DRY_RUN" || this.state === "ARMED_DEMO") && blocking) {
      await this.engine.haltCollection("collection-blocking cause");
      this.watcher.stop();
      this.log("error", "HALT", `جمع‌آوری متوقف شد: ${this.haltReasons.filter((r) => COLLECTION_BLOCKING.has(r)).map((r) => HALT_REASON_FA[r]).join("، ")}`);
    }
    await this.engine.onSnapshot(this.snapshot(), this.currentSignal());
    if (!WATCH_STATES.has(this.state)) this.watcher.stop();
    this.renderNow();
  }

  /** Asks the service worker for the newest ounce snapshot; a NEW publication is an effective XAU change. */
  async pullOunce(): Promise<void> {
    try {
      const r = await this.deps.send({ type: "GET_OUNCE" });
      if (r.ok && "ounce" in r) {
        const prev = this.ounce?.quote ?? null;
        this.ounce = r.ounce;
        const q = r.ounce.quote;
        if (q && (!prev || prev.updatedAtUtcMs !== q.updatedAtUtcMs || prev.price !== q.price)) {
          this.tracker.onXau(q.price, q.updatedAtUtcMs, this.sched.now());
          this.noteCancel();
          this.requestEvaluation();
        }
      } else if (!r.ok) this.log("warn", "OUNCE_MSG", `دریافت اونس از سرویس‌ورکر ناموفق: ${r.error}`);
    } catch (e) {
      this.storageOk = false;
      this.log("error", "SW_UNREACHABLE", `ارتباط با سرویس‌ورکر قطع است: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Real-time source / FX status (display + fast pull while LIVE). */
  async pullFeeds(): Promise<void> {
    try {
      const r = await this.deps.send({ type: "GET_FEEDS" });
      this.feeds = r.ok && "feeds" in r ? r.feeds : null;
    } catch {
      this.feeds = null;
    }
    const live = this.active && this.feeds?.xau.liveLabel === true;
    if (live && !this.fastOunce) this.fastOunce = setInterval(() => void this.pullOunce(), 1000);
    if (!live && this.fastOunce) {
      clearInterval(this.fastOunce);
      this.fastOunce = null;
    }
  }

  /** Chart from REAL logged data in the service worker (display only). */
  async refreshChart(): Promise<void> {
    try {
      const c = await this.deps.send({ type: "GET_CHART", windowMs: 2 * 3600_000 });
      if (c.ok && "chart" in c) this.chart = c.chart;
    } catch {
      // Display only.
    }
  }

  /** Coalesced re-evaluation after an effective input change (one in flight, one queued). */
  requestEvaluation(): void {
    if (this.evalInFlight) {
      this.evalAgain = true;
      return;
    }
    this.evalInFlight = (async () => {
      do {
        this.evalAgain = false;
        await this.evaluateNow();
      } while (this.evalAgain);
    })().finally(() => {
      this.evalInFlight = null;
    });
  }

  /** Waits for any queued evaluation (tests / pre-action). */
  async settleEvaluation(): Promise<void> {
    while (this.evalInFlight) await this.evalInFlight;
  }

  /** Recomputes the decision from the freshest REAL logged rows and hands it to the tracker. */
  async evaluateNow(): Promise<void> {
    const v = (r: FieldRead | undefined | null) => (r && r.status === "OK" ? r.value : null);
    this.evaluations += 1;
    try {
      const a = await this.deps.send({
        type: "GET_ANALYSIS",
        account: { portfolioValue: v(this.account?.portfolioValue), blockedAmount: v(this.account?.blockedAmount), margin: v(this.account?.margin), volume: this.volume, displayedSpreadLines: v(this.spread) },
      });
      if (a.ok && "analysis" in a) {
        this.analysis = a.analysis;
        const dd = a.analysis.decision;
        if (dd.inputs) {
          this.tracker.apply(
            {
              computedAtUtcMs: a.analysis.computedAtUtcMs,
              direction: dd.direction,
              expectedNetLines: dd.expectedNetLines,
              expiresAtUtcMs: dd.expiresAtUtcMs,
              autoTradeEligible: dd.autoTradeEligible === true,
              executionLatencyMs: dd.executionLatencyMs ?? null,
              remainingOpportunityWindowMs: dd.remainingOpportunityWindowMs ?? null,
              rejectionsFa: dd.rejectionsFa,
              inputs: dd.inputs,
            },
            this.sched.now(),
          );
          this.noteCancel();
        }
      }
    } catch {
      // Analysis is advisory; failure leaves values «نامشخص» and no signal.
    }
  }

  /** Logs a signal cancellation once. */
  private noteCancel(): void {
    const c = this.tracker.state().lastCancel;
    if (!c || !c.signalId) return;
    const key = `${c.signalId}:${c.reason}`;
    if (key === this.lastCancelLogged) return;
    this.lastCancelLogged = key;
    this.log("info", "SIGNAL_CANCEL", `${CANCEL_FA[c.reason]} (${c.signalId})`);
  }

  private signalEnv(now: number) {
    return { ounceFreshness: classifyFreshness(this.ounce?.quote ?? null, now), daryaLastChangeAtUtcMs: this.lastDaryaChangeAtUtcMs, fxValid: null };
  }

  private toEntrySignal(s: TrackedSignal): EntrySignal {
    return {
      id: s.id,
      direction: s.direction,
      expectedNetLines: s.expectedNetLines,
      expiresAtUtcMs: s.expiresAtUtcMs,
      autoTradeEligible: s.autoTradeEligible,
      reason: `${s.modelVersion}; xau@${s.inputs.xauPublishedAtUtcMs ?? "?"} darya@${s.inputs.daryaObservedAtUtcMs ?? "?"}; window ${s.remainingOpportunityWindowMs ?? "?"} ms vs exec ${s.executionLatencyMs ?? "?"} ms`,
    };
  }

  async start(): Promise<void> {
    if (!this.active) return;
    if (!(await this.engine.startMonitoring())) {
      this.renderNow();
      return;
    }
    this.watcher.start();
    this.log("info", "START", "پایش شروع شد (اجرای خشک پیش‌فرض است؛ هیچ کلیکی انجام نمی‌شود).");
    await this.tick();
  }

  async dryRun(): Promise<void> {
    if (!this.active) return;
    if (await this.engine.startDryRun()) this.watcher.start();
    await this.tick();
  }

  async stop(): Promise<void> {
    if (await this.engine.stop()) {
      this.watcher.stop();
      this.log("info", "STOP", "پایش متوقف شد.");
    }
    this.renderNow();
  }

  /** Emergency stop: locks entries now; an open/uncertain position keeps being monitored and can still be closed in a controlled way. */
  async emergency(): Promise<void> {
    if (!(await this.engine.emergency())) this.storageOk = false;
    if (!POSITION_STATES.has(this.state)) this.watcher.stop();
    this.renderNow();
  }

  async recheck(): Promise<void> {
    this.watcher.readNow();
    this.account = readAccount(this.deps.doc, this.calibration);
    const snap = this.snapshot();
    await this.engine.recheck(snap, "USER");
    if (WATCH_STATES.has(this.state)) this.watcher.start();
    await this.tick();
  }

  async closeRetry(): Promise<void> {
    const snap = this.snapshot();
    const mode = this.state === "CLOSE_PENDING" ? "USER_RETRY" : "USER";
    await this.engine.requestClose(this.emergencyStop ? "EMERGENCY_MANUAL" : "MANUAL", snap, mode);
    await this.tick();
  }

  /**
   * 1.2.1: parses the «سفارش ها» panel and logs the OBSERVED bid–ask width when it changes. Observation
   * only: the round-trip cost model (owner value, 12 lines) is NOT changed by it, and the levels are never
   * treated as executable/confirmed prices.
   */
  observeOrderBook(): void {
    try {
      this.orderBook = parseOrderBook(this.deps.doc);
    } catch {
      this.orderBook = null;
    }
    const b = this.orderBook;
    const w = b && b.status === "OK" ? b.widthLines : null;
    if (w === this.lastLoggedBookWidth) return;
    this.lastLoggedBookWidth = w;
    if (b && w !== null) {
      this.log(
        "info",
        "ORDER_BOOK_WIDTH",
        `پهنای مشاهده‌شدهٔ دفتر سفارش (OBSERVED_ORDER_BOOK، قابل‌اجرا تأیید نشده): ${w} خط — بهترین خرید ${b.bestBid ?? "?"} / بهترین فروش ${b.bestAsk ?? "?"} / «قیمت لحظه‌ای» ${b.dividerPrice ?? "?"}${b.levelStep !== null ? ` / گام سطوح ${b.levelStep}` : ""}${b.dividerInside === false ? " / قیمت لحظه‌ای بیرون از بازهٔ دفتر" : ""}. مدل هزینهٔ رفت‌وبرگشت تغییر نکرد.`,
      );
    }
  }

  /** Page snapshot for the engine: page values only (null when unreadable). */
  snapshot(): PageSnapshot {
    const now = this.sched.now();
    const u = checkUrl(this.deps.win.location.href);
    const num = (r: FieldRead | undefined | null) => (r && r.status === "OK" ? r.value : null);
    const acc = this.account ?? readAccount(this.deps.doc, this.calibration);
    const line = readField(this.deps.doc, this.calibration.lineValue);
    return {
      atUtcMs: now,
      hostOk: u.ok || u.reason === "PATH",
      pathOk: u.ok,
      demoVerified: this.demo.verified,
      priceStatus: this.lastRead?.status ?? "NOT_CALIBRATED",
      price: num(this.lastRead),
      msSincePriceSeen: this.watcher.lastValidAtUtcMs === null ? null : now - this.watcher.lastValidAtUtcMs,
      totalBalance: num(acc.totalBalance),
      portfolioValue: num(acc.portfolioValue),
      blockedAmount: num(acc.blockedAmount),
      margin: num(acc.margin),
      pageVolume: this.controlStatus.volumeInput === "OK" ? this.volume : null,
      displayedSpreadLines: num(this.spread),
      lineValue: num(line),
      ounceFreshness: classifyFreshness(this.ounce?.quote ?? null, now),
      // 1.2.1: read fresh from the page on every snapshot (fail closed: anything but UNIT / QUICK blocks entry).
      portfolioType: readPortfolioType(this.deps.doc),
      orderTab: readOrderCard(this.deps.doc).tab,
    };
  }

  /**
   * Called by the click executor immediately before an entry click: re-reads the page NOW and
   * evaluates the ten-condition gate independently (machine treated as armed, no position).
   */
  async freshEntryGate(req: EntryRequest) {
    const since = this.sched.now();
    this.watcher.readNow();
    this.demo = this.adapter.verifyDemo(this.deps.doc, this.deps.win.location.href, this.calibration.demoIndicator);
    this.account = readAccount(this.deps.doc, this.calibration);
    this.revalidateControls();
    this.spread = readField(this.deps.doc, this.calibration.spread);
    // 1.1 §7.6: recompute from the freshest valid data RIGHT NOW (newest ounce, newest logged rows);
    // only a signal (re)applied by this evaluation may authorise the click.
    let sig: EntrySignal | null;
    if (this.deps.testSignalSource) sig = this.deps.testSignalSource();
    else {
      await this.settleEvaluation();
      await this.pullOunce();
      await this.settleEvaluation();
      await this.evaluateNow();
      const now = this.sched.now();
      const t = this.tracker.freshForAction(now, since, this.signalEnv(now));
      sig = t ? this.toEntrySignal(t) : null;
    }
    return this.engine.gateForFreshEntry(this.snapshot(), sig && sig.direction === req.side ? sig : null);
  }

  /**
   * PRICE_LEVELS mode only (opt-in, semantics of the site fields NOT confirmed by the owner):
   * TP level = price ± (TP_net/line value + round-trip cost lines); SL level = price ∓ max(1, SL_net/line value − cost lines).
   */
  pageTpSlLevels(req: EntryRequest): { tp: number; sl: number } | null {
    const price = this.lastRead && this.lastRead.status === "OK" ? this.lastRead.value : null;
    const p = this.store.doc.settings.profiles[this.store.doc.settings.profileId];
    const perLine = DEFAULT_COST_CONFIG.tomanPerLinePerVolume;
    if (price === null || !(perLine > 0)) return null;
    const cost = this.costLines();
    const tpLines = Math.ceil(p.takeProfitToman / perLine + cost);
    const slLines = Math.max(1, Math.floor(p.stopLossToman / perLine - cost));
    const dir = req.side === "BUY" ? 1 : -1;
    return { tp: price + dir * tpLines, sl: price - dir * slLines };
  }

  /**
   * Current strategy signal from the tracker (null when none, expired, cancelled, or when a newer input
   * arrived and has not been evaluated yet). `this.analysis` alone never yields a signal.
   */
  currentSignal(): EntrySignal | null {
    if (this.deps.testSignalSource) return this.deps.testSignalSource();
    const now = this.sched.now();
    const t = this.tracker.current(now, this.signalEnv(now));
    this.noteCancel();
    return t ? this.toEntrySignal(t) : null;
  }

  private async recordSample(s: MazanehSample): Promise<void> {
    if (!WATCH_STATES.has(this.state)) return;
    this.samplesThisSession += 1;
    try {
      await this.deps.kv.write<PersistedLastMazaneh>(KEYS.lastMazaneh, { price: s.price, seq: s.seq, tsUtcMs: s.tsUtcMs });
      const r = await this.deps.send({ type: "RECORD_MAZANEH", sample: s });
      if (!r.ok) throw new Error(r.error);
      // Effective mazaneh change ⇒ residual must be re-evaluated (spec §7.2).
      this.lastDaryaChangeAtUtcMs = s.tsUtcMs;
      this.tracker.onDarya(s.tsUtcMs);
      this.requestEvaluation();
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
      if (was !== undefined && was !== now && this.controls[f])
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
      if (this.adapter.verifyDemo(this.deps.doc, this.deps.win.location.href, sel).verified) {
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
    this.log(failed.length ? "warn" : "info", "CALIBRATE_HINTS", `پیشنهاد خودکار: پذیرفته ${done.length} (${done.join("، ")})${failed.length ? ` — ناموفق: ${failed.join("، ")}` : ""}. دکمهٔ بستن معامله و ورودی‌های حد سود/ضرر سایت هرگز پیشنهاد نمی‌شوند؛ بستن معامله باید دستی و هنگام وجود معاملهٔ باز کالیبره شود.`);
    await this.tick();
  }

  private beginPick(f: PickField): void {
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
    if (field === "tradeClose") {
      const r = fingerprintTradeClose(this.deps.doc, target, this.sched.now());
      if (!r.ok) {
        this.log("warn", "CALIBRATE_REJECT", `انتخاب دکمهٔ بستن معامله رد شد: ${TRADE_CLOSE_STATUS_FA[r.status]}`);
        this.renderNow();
        return;
      }
      this.tradeClose = r.cal;
      this.pickingFor = null;
      this.deps.kv.write(KEYS.tradeClose, this.tradeClose).catch(() => {
        this.storageOk = false;
      });
      this.log("info", "CALIBRATED", `دکمهٔ بستن معامله در ردیف «معاملات باز» کالیبره شد (مسیر در ردیف ${r.cal.pathInRow.join("/")}، متن «${r.cal.text}»). هنگام بستن، دکمه در ردیف همان معامله دوباره شناسایی می‌شود.`);
      void this.tick();
      return;
    }
    if ((CONTROL_FIELDS as readonly string[]).includes(field)) {
      const cf = field as ControlField;
      const r = fingerprintControl(cf, target, this.sched.now());
      if (!r.ok) {
        this.log("warn", "CALIBRATE_REJECT", `انتخاب ${cf} رد شد: ${CONTROL_STATUS_FA[r.status]}`);
        this.renderNow();
        return;
      }
      this.controls = { ...this.controls, [cf]: r.fp };
      this.pickingFor = null;
      this.deps.kv.write(KEYS.controls, this.controls).catch(() => {
        this.storageOk = false;
      });
      this.log("info", "CALIBRATED", `عنصر کنترلی ذخیره شد (هنگام کالیبراسیون کلیک به سایت نرسید): ${cf} → ${r.fp.selector}`);
      void this.tick();
      return;
    }
    const rf = field as ReadField;
    const selector = selectorFor(target);
    if (rf === "demoIndicator") {
      const v = this.adapter.verifyDemo(this.deps.doc, this.deps.win.location.href, selector);
      if (!v.verified) {
        this.log("warn", "CALIBRATE_REJECT", `عنصر انتخاب‌شده نشانهٔ دمو معتبر نیست (${v.reason}).`);
        this.renderNow();
        return;
      }
    } else {
      const r = readField(this.deps.doc, selector);
      if (r.status !== "OK" && r.status !== "DASH") {
        this.log("warn", "CALIBRATE_REJECT", `انتخاب رد شد: ${FIELD_STATUS_FA[r.status]} (${selector})`);
        this.renderNow();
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
      botStateFa: STATE_FA[this.state],
      position: this.positionPanel(),
      halted: this.haltReasons.length > 0,
      haltReasonsFa: entryReasons.length ? [`ورود جدید ممنوع:`, ...entryReasons] : [],
      demo: { verified: this.demo.verified, evidence: this.demo.evidence, reasonFa: DEMO_REASON_FA[this.demo.reason], hintFa: this.demo.hintFa ?? null },
      observed: this.observedView(),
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
      tradeClose: { ok: tradeCloseCalibrationStatus(this.tradeClose) === "OK", statusFa: TRADE_CLOSE_STATUS_FA[tradeCloseCalibrationStatus(this.tradeClose)] },
      actuatorBlockersFa: this.actuator.readiness(),
      conflictFa: this.conflictFa(),
      samplesRecorded: this.samplesThisSession,
      feeds: this.feeds,
      events: this.events.slice(0, 30).map((e) => ({ time: new Date(e.tsUtcMs).toLocaleTimeString("fa-IR"), level: e.level, text: e.text })),
    };
  }

  /**
   * 1.3.1: Persian description of OTHER DaryaGold-bot builds' panels on this page (any version), or null.
   * Read-only — those elements are never modified or removed. Non-null ⇒ observe-only (actuator).
   */
  conflictFa(): string | null {
    if (!this.active) return null;
    const others = otherDgPanels(this.deps.doc, this.panel.hostElement);
    if (others.length === 0) return null;
    const vers = Array.from(new Set(others.map(dgPanelVersionFa)));
    return `${others.length.toLocaleString("fa-IR")} پنل دیگر (نسخهٔ ${vers.join("، ")}) — تا وقتی فعال است این نسخه فقط مشاهده می‌کند و هیچ کلیکی نمی‌زند. اگر همین الان افزونه را دوباره بارگذاری کرده‌اید، صفحه را یک بار تازه کنید.`;
  }

  private checkConflict(): void {
    const c = this.conflictFa();
    if (c === this.lastConflict) return;
    this.lastConflict = c;
    if (c) this.log("error", "EXT_CONFLICT", `نسخهٔ دیگری از افزونه در صفحه فعال است؛ حالت فقط‌مشاهده (بدون کلیک). ${c}`);
    else this.log("info", "EXT_CONFLICT_CLEARED", "پنل نسخهٔ دیگر دیگر در صفحه نیست؛ حالت فقط‌مشاهده برداشته شد.");
    this.renderNow();
  }

  /** 1.2.1 read-only page facts for the panel: «نوع پرتفو», «ثبت سفارش» tab, OBSERVED order book. */
  observedView(): NonNullable<PanelView["observed"]> {
    const pt = readPortfolioType(this.deps.doc);
    const tab = readOrderCard(this.deps.doc).tab;
    const b = this.orderBook;
    return {
      portfolioTypeFa: PORTFOLIO_TYPE_FA[pt],
      portfolioTypeOk: pt === "UNIT",
      orderTabFa: ORDER_TAB_FA[tab],
      orderTabOk: tab === "QUICK",
      book: b && b.status === "OK" ? { bestBid: b.bestBid, bestAsk: b.bestAsk, widthLines: b.widthLines, dividerPrice: b.dividerPrice, levelStep: b.levelStep } : null,
      bookStatus: b ? b.status : "NOT_FOUND",
    };
  }

  positionPanel(): PositionPanelView {
    const m = this.engine.m;
    const p = m.position;
    const snap = this.snapshot();
    const t = p ? this.engine.theoreticalNet(p, snap.price, snap) : null;
    return {
      state: m.state,
      stateFa: STATE_FA[m.state],
      actuatorEnabled: this.engine.actuatorCanAct,
      actuatorNoteFa: this.actuator.readiness().join("؛ ") || "آماده",
      emergency: m.emergencyStop,
      armed: m.state === "ARMED_DEMO",
      canArm: m.state === "DRY_RUN",
      lock: m.openCheckLock ? { blockedBefore: m.openCheckLock.blockedBefore, blockedSeen: m.openCheckLock.blockedSeen, portfolioBefore: m.openCheckLock.portfolioBefore, portfolioSeen: m.openCheckLock.portfolioSeen } : null,
      position: p
        ? {
            side: p.side,
            volume: p.volume,
            entryPrice: p.entryDisplayedPrice,
            blockedBefore: p.before.blockedAmount,
            blockedAfterOpen: p.afterOpen?.blockedAmount ?? null,
            expectedIncrease: p.expectedBlockedIncrease,
            tp: p.takeProfitToman,
            sl: p.stopLossToman,
            theoreticalNet: t ? t.net : null,
            closeLast: p.close?.last ?? null,
          }
        : null,
      canRecheckOpen: m.openCheckLock !== null,
      canRecheck: m.state === "RECOVERY_REQUIRED" || m.state === "UNKNOWN",
      canClose: m.state === "OPEN" || m.state === "CLOSE_PENDING",
      gate: (this.engine.lastGate?.checks ?? []).map((c) => ({ label: GATE_FA[c.id], ok: c.ok, detail: c.detail })),
      haltCausesFa: this.engine.lastHaltCauses.map((c) => HALT_CAUSE_FA[c]),
      latchedFa: m.latched.map((c) => HALT_CAUSE_FA[c]),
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
