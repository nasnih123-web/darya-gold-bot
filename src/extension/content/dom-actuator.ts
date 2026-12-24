/**
 * DomPageActuator — the ONLY code in the product that clicks or writes into the DaryaGold page
 * (Phase 7). Demo mazaneh market only.
 *
 * It does not trust its caller. Immediately before every click it re-checks, from the live page and
 * the persisted machine document, every condition itself and answers NOT_SENT (nothing touched)
 * when any one fails:
 *   1. exact URL https://daryagold.com/market/demo/mazaneh (no www, no port, no credentials);
 *   2. the site-owned page heading «دمو(ی) معاملات مظنه» (outside every extension element);
 *   0. the BUILD-LEVEL operational lock is open (src/core/execution/operational-lock.ts): this build was
 *      produced with a valid written-permission record. A panel tick / USER_DECLARED is NOT permission;
 *      without the record every click is refused and arming is refused (1.1 remediation, spec §12);
 *   3. the owner-permission declaration box is ticked in the settings (USER_DECLARED, not verified;
 *      necessary but never sufficient);
 *   4. the trade-row close button is calibrated (an entry that cannot be exited is never opened);
 *   5. entry: the user explicitly armed the demo (armedAtUtcMs), no emergency stop, the persisted
 *      machine is ENTRY_PENDING for THIS trade id with no earlier actuation, and a FRESH evaluation
 *      of the ten-condition gate (§4) from a new page read passes;
 *      close: the persisted machine is CLOSE_PENDING for THIS trade id (emergency stop does not
 *      block a controlled close, §21);
 *   6. the target element is re-identified now: buy/sell by its stored fingerprint (unique,
 *      site-owned, same tag and exact text «خرید»/«فروش», inside «ثبت سفارش», enabled); close by
 *      the open-trades row of THIS position (side + volume) and the calibrated path in that row;
 *   8. (1.3.1) no other DaryaGold-bot build's panel is on the page (observe-only while one is) — checked in
 *      readiness() and in pageCheck(), i.e. at the start and again as the last look before the click;
 *   7. the denylist (portfolio «بستن», «افزایش/کاهش پرتفو», «لغو سفارش») is checked on the element
 *      itself, then URL and heading are checked once more, then exactly ONE click is fired.
 * One click per request: a second request for the same trade (or the same close attempt) is never
 * clicked and answers UNKNOWN, which the engine escalates to RECOVERY_REQUIRED. There is no
 * automatic resend anywhere. Nothing here decides that a position opened or closed: only the
 * page's blocked amount does (engine, §12).
 *
 * 1.3 TRADE COPIER (follower page only): requestCopyOpen / requestCopyClose are the two other click paths.
 * They do NOT use the latency-bot gate (the trade decision is the owner's manual trade in the leader
 * account), but re-check their own conditions immediately before the click: the copier BUILD lock
 * (core/copier/copier-lock.ts: permission record with copy-trading scope, or the local FIXTURE), copier
 * readiness (buy/sell/«حجم»/«حد سود»/«حد ضرر» and the row close calibrated), exact URL + demo identity,
 * the latency bot idle, «سریع» + «یک واحدی», the units/TP/SL written AND read back equal to the leader's,
 * the denylist, and one click per copy id with no retry. Confirmation is the follower controller's job
 * (blocked amount), never this file's.
 */
import type { ActuationResult, CloseRequest, EntryRequest, PageActuator } from "../../core/execution/actuator";
import type { MachineDoc } from "../../core/execution/doc";
import type { GateResult } from "../../core/execution/gate";
import type { RiskSettings } from "../../core/risk/profiles";
import type { LogFn } from "../../core/execution/engine";
import { checkUrl } from "./url-guard";
import { verifyDemo } from "./demo-verify";
import { readOrderCard, readPortfolioType } from "./observed-page";
import { denyReason, inOrderCard, norm } from "./hints";
import { isExtensionOwned } from "./page-reader";
import { readVolume, validateControl, type ControlCalibration } from "./controls";
import { currentLockStatus, type LockStatus } from "../../core/execution/operational-lock";
import { hasFixtureMarker } from "./fixture-marker";
import { isTradeCloseCalibration, resolveTradeClose, TRADE_CLOSE_STATUS_FA, type TradeCloseCalibration } from "./open-trades";
import { demoCopierLock, type CopierLockStatus } from "../../core/copier/copier-lock";
import { compiledE2eFixtureUnlock, compiledPermissionRecord } from "../../core/execution/operational-lock";

export interface DomActuatorDeps {
  readonly doc: Document;
  readonly win: Window;
  readonly now: () => number;
  readonly machine: () => MachineDoc;
  readonly settings: () => RiskSettings;
  readonly controls: () => ControlCalibration;
  readonly tradeClose: () => TradeCloseCalibration | null;
  readonly demoIndicator: () => string | undefined;
  /** Fresh, independent ten-condition gate from a NEW page read (machine treated as armed, no position). */
  readonly freshEntryGate: (req: EntryRequest) => GateResult | Promise<GateResult>;
  /** PRICE_LEVELS mode only: TP / SL price levels for this entry, or null when they cannot be computed. */
  readonly pageTpSlLevels: (req: EntryRequest) => { readonly tp: number; readonly sl: number } | null;
  readonly log: LogFn;
  /**
   * Build-level operational lock. Production never passes it (defaults to this build's compiled
   * status); unit tests inject an explicit status.
   */
  readonly lockStatus?: () => LockStatus;
  // ── 1.3 TRADE COPIER (follower) ──
  /** Copier build lock (DEMO). Production never passes it (compiled record + fixture marker); tests inject. */
  readonly copierLock?: () => CopierLockStatus;
  /** The owner confirmed that the «حد سود»/«حد ضرر» order inputs take the same PRICE levels the open-trades row shows. */
  readonly copierTpSlConfirmed?: () => boolean;
  /** The latency-bot state machine is idle (no arm, no position): the copier and the bot never act together. */
  readonly strategyIdle?: () => boolean;
  /**
   * 1.3.1: Persian reason when another DaryaGold-bot build's panel is on this page, else null. While it is
   * non-null this build is OBSERVE-ONLY: arming is refused and every click path (entry, close, copy open,
   * copy close) answers NOT_SENT — checked at the start and again immediately before the click.
   */
  readonly conflict?: () => string | null;
}

/** One copied OPEN on the follower page: identical units, TP and SL to the leader row. */
export interface CopyOpenRequest {
  readonly copyId: string;
  readonly side: EntryRequest["side"];
  readonly volume: number;
  readonly tp: number | null;
  readonly sl: number | null;
}

/** One copied CLOSE on the follower page: the follower's own row (side, volume, entry price). */
export interface CopyCloseRequest {
  readonly copyId: string;
  readonly side: EntryRequest["side"];
  readonly volume: number;
  readonly entryPrice: number;
}

export interface CopyActuationResult extends ActuationResult {
  /** Hi-res wall ms of the click (SENT only). */
  readonly clickMs: number | null;
}

export const DOM_ACTUATOR_ID = "dom-demo-1.0";
const SIDE_TEXT = { BUY: "خرید", SELL: "فروش" } as const;

type Check = { ok: true } | { ok: false; why: string };
const ok: Check = { ok: true };
const no = (why: string): Check => ({ ok: false, why });

export class DomPageActuator implements PageActuator {
  readonly id = DOM_ACTUATOR_ID;
  private readonly sentEntries = new Set<string>();
  private readonly sentCloses = new Set<string>();
  private readonly sentCopyOpens = new Set<string>();
  private readonly sentCopyCloses = new Set<string>();
  /** Number of clicks fired (diagnostics/tests). */
  clicks = 0;

  constructor(private readonly d: DomActuatorDeps) {}

  /** Static blockers (no page state needed). Non-empty ⇒ arming is refused and nothing can act. */
  /** Build-level lock status (see operational-lock.ts). */
  lock(): LockStatus {
    return this.d.lockStatus ? this.d.lockStatus() : currentLockStatus(this.d.now(), hasFixtureMarker(this.d.doc));
  }

  /** 1.3.1: another DaryaGold-bot build is active on this page ⇒ observe-only (no clicks). */
  private conflictReason(): string | null {
    const c = this.d.conflict?.() ?? null;
    return c ? `حالت فقط‌مشاهده: نسخهٔ دیگری از افزونهٔ ربات دریاگلد در همین صفحه فعال است (${c})` : null;
  }

  readiness(): string[] {
    const r: string[] = [];
    const cf = this.conflictReason();
    if (cf) r.push(cf);
    const lock = this.lock();
    if (!lock.unlocked) r.push(...lock.reasonsFa);
    const s = this.d.settings();
    if (s.ownerPermissionDeclared !== true) r.push("اعلام مالک دربارهٔ اجازهٔ کتبی پشتیبانی در تنظیمات تیک نخورده است");
    if (!isTradeCloseCalibration(this.d.tradeClose())) r.push("دکمهٔ «بستن معامله» در ردیف «معاملات باز» کالیبره نشده (بدون راه خروج، ورود ممنوع است)");
    const c = this.d.controls();
    if (!c.buyButton || !c.sellButton) r.push("دکمه‌های خرید/فروش کالیبره نشده‌اند");
    if (!c.volumeInput) r.push("ورودی حجم کالیبره نشده است");
    if (s.pageTpSlMode === "PRICE_LEVELS" && (!c.tpInput || !c.slInput)) r.push("حالت نوشتن حد سود/ضرر در سایت فعال است ولی ورودی‌های آن کالیبره نشده‌اند");
    return r;
  }

  get canAct(): boolean {
    return this.readiness().length === 0;
  }

  private pageCheck(): Check {
    const cf = this.conflictReason();
    if (cf) return no(cf);
    const href = this.d.win.location.href;
    const u = checkUrl(href);
    if (!u.ok) return no(`آدرس مجاز نیست (${u.reason})`);
    if (this.d.win.top !== this.d.win) return no("داخل iframe");
    const demo = verifyDemo(this.d.doc, href, this.d.demoIndicator());
    if (!demo.verified) return no(`نشانهٔ دموی صفحه تأیید نشد (${demo.reason})`);
    return ok;
  }

  private commonCheck(): Check {
    const r = this.readiness();
    if (r.length) return no(r.join("؛ "));
    return this.pageCheck();
  }

  private refuse(kind: "ENTRY" | "CLOSE", why: string, data?: Readonly<Record<string, unknown>>): ActuationResult {
    this.d.log("warn", kind === "ENTRY" ? "ACTUATE_ENTRY_REFUSED" : "ACTUATE_CLOSE_REFUSED", `هیچ کلیکی انجام نشد: ${why}`, data);
    return { status: "NOT_SENT", detail: why };
  }

  /** Resolves a stored buy/sell fingerprint to the live element after full validation, or explains why not. */
  private sideButton(side: EntryRequest["side"]): { el: HTMLElement } | { why: string } {
    const field = side === "BUY" ? "buyButton" : "sellButton";
    const fp = this.d.controls()[field];
    const st = validateControl(this.d.doc, field, fp);
    if (st !== "OK" || !fp) return { why: `${field}: ${st}` };
    const site = Array.from(this.d.doc.querySelectorAll(fp.selector)).filter((e) => !isExtensionOwned(e));
    if (site.length !== 1) return { why: `${field}: ${site.length} عنصر` };
    const el = site[0] as HTMLElement;
    if (norm(el.textContent) !== SIDE_TEXT[side]) return { why: `${field}: متن «${norm(el.textContent).slice(0, 20)}» ≠ «${SIDE_TEXT[side]}»` };
    if (denyReason(el) !== null) return { why: `${field}: فهرست ممنوع ${denyReason(el)}` };
    if (!inOrderCard(this.d.doc, el)) return { why: `${field}: خارج از کارت «ثبت سفارش»` };
    if ((el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true") return { why: `${field}: غیرفعال` };
    return { el };
  }

  /**
   * Writes a number (or clears, value null) into a calibrated SITE input the way a user edit would be seen by
   * the page, then reads it back. Used for «حد سود»/«حد ضرر» (PRICE_LEVELS mode) and, 1.3 copier only, «حجم».
   */
  private writeInput(field: "volumeInput" | "tpInput" | "slInput", value: number | null): Check {
    const fp = this.d.controls()[field];
    if (validateControl(this.d.doc, field, fp) !== "OK" || !fp) return no(`${field} معتبر نیست`);
    const el = this.d.doc.querySelector(fp.selector);
    if (!el || el.tagName !== "INPUT" || isExtensionOwned(el) || !inOrderCard(this.d.doc, el)) return no(`${field} خارج از کارت «ثبت سفارش»`);
    const input = el as HTMLInputElement;
    if (input.readOnly || input.disabled) return no(`${field}: فقط‌خواندنی/غیرفعال — نوشتن ممکن نیست`);
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, "value")?.set;
    if (!setter) return no(`${field}: امکان نوشتن نیست`);
    setter.call(input, value === null ? "" : String(value));
    const WinEvent = (this.d.win as Window & typeof globalThis).Event;
    input.dispatchEvent(new WinEvent("input", { bubbles: true }));
    input.dispatchEvent(new WinEvent("change", { bubbles: true }));
    if (value === null) return norm(input.value) === "" ? ok : no(`${field}: پاک نشد («${norm(input.value).slice(0, 20)}»)`);
    const back = readVolume(this.d.doc, fp, field);
    if (back === null || Math.abs(back - value) > 1e-9) return no(`${field}: بازخوانی ${back ?? "نامشخص"} ≠ ${value}`);
    return ok;
  }

  /** The single click call site of the product. Callers MUST have passed every check above. */
  private fire(el: HTMLElement): void {
    this.clicks += 1;
    el.click();
  }

  async requestEntry(req: EntryRequest): Promise<ActuationResult> {
    const c = this.commonCheck();
    if (!c.ok) return this.refuse("ENTRY", c.why);
    const m = this.d.machine();
    if (this.sentEntries.has(req.tradeId)) {
      this.d.log("error", "ACTUATE_DUPLICATE", `درخواست دوم ورود برای ${req.tradeId} کلیک نشد؛ وضعیت نامشخص اعلام شد.`);
      return { status: "UNKNOWN", detail: "duplicate entry request — never clicked twice" };
    }
    if (m.state !== "ENTRY_PENDING" || !m.position || m.position.tradeId !== req.tradeId || m.position.entryActuation !== null) return this.refuse("ENTRY", `وضعیت ماشین ${m.state} با این درخواست نمی‌خواند`);
    if (m.position.side !== req.side || m.position.volume !== req.volume) return this.refuse("ENTRY", "جهت/حجم درخواست با موقعیت ثبت‌شده نمی‌خواند");
    if (m.armedAtUtcMs === null) return this.refuse("ENTRY", "دمو به‌صورت صریح فعال نشده است");
    if (m.emergencyStop) return this.refuse("ENTRY", "توقف اضطراری فعال است");
    let gate: GateResult;
    try {
      gate = await this.d.freshEntryGate(req);
    } catch (e) {
      return this.refuse("ENTRY", `ارزیابی دوبارهٔ دروازه شکست خورد: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!gate.ok || gate.checks.length !== 10 || gate.checks.some((x) => !x.ok)) return this.refuse("ENTRY", `دروازهٔ ۱۰ شرطی درست پیش از کلیک برقرار نیست: ${gate.failed.join("، ")}`, { failed: gate.failed });
    const vol = readVolume(this.d.doc, this.d.controls().volumeInput);
    if (vol === null || Math.abs(vol - req.volume) > 1e-9) return this.refuse("ENTRY", `حجم صفحه ${vol ?? "نامشخص"} ≠ حجم درخواست ${req.volume}`);
    const btn = this.sideButton(req.side);
    if ("why" in btn) return this.refuse("ENTRY", btn.why);
    // 1.2.1: only the «سریع» tab of «ثبت سفارش» may be used, and only a «یک واحدی» portfolio (the meaning of
    // «نیم واحدی» for margin / line value is not confirmed by the owner). Re-read from the page right now.
    const tab = readOrderCard(this.d.doc).tab;
    if (tab !== "QUICK") return this.refuse("ENTRY", `زبانهٔ «ثبت سفارش» «سریع» نیست (${tab})`);
    const pt = readPortfolioType(this.d.doc);
    if (pt !== "UNIT") return this.refuse("ENTRY", `«نوع پرتفو» «یک واحدی» نیست (${pt})`);
    if (this.d.settings().pageTpSlMode === "PRICE_LEVELS") {
      const lv = this.d.pageTpSlLevels(req);
      if (!lv) return this.refuse("ENTRY", "سطوح حد سود/ضرر قابل محاسبه نیست");
      for (const [f, v] of [["tpInput", lv.tp], ["slInput", lv.sl]] as const) {
        const w = this.writeInput(f, v);
        if (!w.ok) return this.refuse("ENTRY", w.why);
      }
    }
    // Last look, immediately before the click: page identity and the element's denylist status.
    const last = this.pageCheck();
    if (!last.ok) return this.refuse("ENTRY", last.why);
    if (denyReason(btn.el) !== null || !btn.el.isConnected) return this.refuse("ENTRY", "عنصر هدف تغییر کرد");
    this.sentEntries.add(req.tradeId);
    this.fire(btn.el);
    this.d.log("info", "ACTUATE_ENTRY_SENT", `یک کلیک «${SIDE_TEXT[req.side]}» حجم ${req.volume} ارسال شد (${req.tradeId}). بازشدن فقط با افزایش مبلغ مسدود تأیید می‌شود.`);
    return { status: "SENT", detail: `clicked ${req.side} once` };
  }

  async requestClose(req: CloseRequest): Promise<ActuationResult> {
    const c = this.commonCheck();
    if (!c.ok) return this.refuse("CLOSE", c.why);
    const m = this.d.machine();
    if (m.state !== "CLOSE_PENDING" || !m.position || m.position.tradeId !== req.tradeId || !m.position.close) return this.refuse("CLOSE", `وضعیت ماشین ${m.state} با درخواست بستن نمی‌خواند`);
    if (m.position.side !== req.side || m.position.volume !== req.volume) return this.refuse("CLOSE", "جهت/حجم درخواست با موقعیت ثبت‌شده نمی‌خواند");
    const key = `${req.tradeId}#${m.position.close.attempts}`;
    if (this.sentCloses.has(key)) {
      this.d.log("error", "ACTUATE_DUPLICATE", `درخواست تکراری بستن (${key}) کلیک نشد؛ وضعیت نامشخص اعلام شد.`);
      return { status: "UNKNOWN", detail: "duplicate close request — never clicked twice" };
    }
    const r = resolveTradeClose(this.d.doc, this.d.tradeClose(), { side: req.side, volume: req.volume });
    if (!r.ok) return this.refuse("CLOSE", `دکمهٔ بستن معامله شناسایی نشد: ${TRADE_CLOSE_STATUS_FA[r.status]}`, { candidates: r.candidates });
    const el = r.el as HTMLElement;
    const last = this.pageCheck();
    if (!last.ok) return this.refuse("CLOSE", last.why);
    if (denyReason(el) !== null || !el.isConnected || isExtensionOwned(el)) return this.refuse("CLOSE", "عنصر هدف تغییر کرد");
    this.sentCloses.add(key);
    this.fire(el);
    this.d.log("info", "ACTUATE_CLOSE_SENT", `یک کلیک «بستن معامله» در ردیف ${req.side === "BUY" ? "خرید" : "فروش"} حجم ${req.volume} ارسال شد (${key}). بسته‌شدن فقط با مسدود = ۰ تأیید می‌شود.`, { candidates: r.candidates });
    return { status: "SENT", detail: "clicked trade-row close once" };
  }

  // ───────────────────────────── 1.3 TRADE COPIER (follower) ─────────────────────────────

  copierLock(): CopierLockStatus {
    return this.d.copierLock ? this.d.copierLock() : demoCopierLock({ record: compiledPermissionRecord(), e2eFixtureUnlock: compiledE2eFixtureUnlock(), fixtureMarkerPresent: hasFixtureMarker(this.d.doc), nowUtcMs: this.d.now() });
  }

  /** Static blockers of the copier follower. Non-empty ⇒ the follower cannot be armed and nothing is clicked. */
  copierReadiness(): string[] {
    const r: string[] = [];
    const cf = this.conflictReason();
    if (cf) r.push(cf);
    const lock = this.copierLock();
    if (!lock.unlocked) r.push(...lock.reasonsFa);
    if (!isTradeCloseCalibration(this.d.tradeClose())) r.push("دکمهٔ «بستن معامله» در ردیف «معاملات باز» حساب دوم کالیبره نشده (بدون راه خروج، کپی ممنوع است)");
    const c = this.d.controls();
    if (!c.buyButton || !c.sellButton) r.push("دکمه‌های خرید/فروش حساب دوم کالیبره نشده‌اند");
    if (!c.volumeInput) r.push("ورودی «حجم» حساب دوم کالیبره نشده است");
    if (!c.tpInput || !c.slInput) r.push("ورودی‌های «حد سود» و «حد ضرر» حساب دوم کالیبره نشده‌اند (برای پرکردن یا خالی‌بودن آن‌ها لازم است)");
    return r;
  }

  private copierCheck(): Check {
    const r = this.copierReadiness();
    if (r.length) return no(r.join("؛ "));
    return this.pageCheck();
  }

  private copyRefuse(kind: "OPEN" | "CLOSE", why: string, data?: Readonly<Record<string, unknown>>): CopyActuationResult {
    this.d.log("warn", kind === "OPEN" ? "COPY_OPEN_REFUSED" : "COPY_CLOSE_REFUSED", `کپی: هیچ کلیکی انجام نشد: ${why}`, data);
    return { status: "NOT_SENT", detail: why, clickMs: null };
  }

  /**
   * Follower OPEN: type the leader's exact units into «حجم», fill «حد سود»/«حد ضرر» identically (or verify
   * empty), re-read everything, then ONE click on «خرید»/«فروش». Never twice for the same copy id; no retry.
   */
  async requestCopyOpen(req: CopyOpenRequest, hiResNow: () => number): Promise<CopyActuationResult> {
    const c = this.copierCheck();
    if (!c.ok) return this.copyRefuse("OPEN", c.why);
    if (this.sentCopyOpens.has(req.copyId)) {
      this.d.log("error", "COPY_DUPLICATE", `درخواست دوم بازکردن کپی ${req.copyId} کلیک نشد.`);
      return { status: "UNKNOWN", detail: "duplicate copy open — never clicked twice", clickMs: null };
    }
    if (this.d.strategyIdle && !this.d.strategyIdle()) return this.copyRefuse("OPEN", "ربات تأخیر در همین صفحه فعال است");
    if (!Number.isInteger(req.volume) || req.volume <= 0) return this.copyRefuse("OPEN", `حجم ${req.volume} عدد صحیح مثبت نیست`);
    if ((req.tp !== null || req.sl !== null) && !(this.d.copierTpSlConfirmed?.() === true)) return this.copyRefuse("OPEN", "معنای ورودی‌های «حد سود/حد ضرر» (سطح قیمت) توسط مالک تأیید نشده — کپی حد سود/ضرر ممکن نیست");
    const tab = readOrderCard(this.d.doc).tab;
    if (tab !== "QUICK") return this.copyRefuse("OPEN", `زبانهٔ «ثبت سفارش» «سریع» نیست (${tab})`);
    const pt = readPortfolioType(this.d.doc);
    if (pt !== "UNIT") return this.copyRefuse("OPEN", `«نوع پرتفو» «یک واحدی» نیست (${pt})`);
    const btn = this.sideButton(req.side);
    if ("why" in btn) return this.copyRefuse("OPEN", btn.why);
    for (const [f, v] of [["volumeInput", req.volume], ["tpInput", req.tp], ["slInput", req.sl]] as const) {
      const w = this.writeInput(f, v);
      if (!w.ok) return this.copyRefuse("OPEN", w.why);
    }
    // Independent re-read of the units right before the click (a site stepper may clamp or round).
    const vol = readVolume(this.d.doc, this.d.controls().volumeInput);
    if (vol === null || Math.abs(vol - req.volume) > 1e-9) return this.copyRefuse("OPEN", `حجم صفحه ${vol ?? "نامشخص"} ≠ حجم حساب اصلی ${req.volume}`);
    const last = this.pageCheck();
    if (!last.ok) return this.copyRefuse("OPEN", last.why);
    if (denyReason(btn.el) !== null || !btn.el.isConnected) return this.copyRefuse("OPEN", "عنصر هدف تغییر کرد");
    this.sentCopyOpens.add(req.copyId);
    const clickMs = hiResNow();
    this.fire(btn.el);
    this.d.log("info", "COPY_OPEN_SENT", `کپی: یک کلیک «${SIDE_TEXT[req.side]}» حجم ${req.volume} حد سود ${req.tp ?? "-"} حد ضرر ${req.sl ?? "-"} (${req.copyId}). تأیید فقط با افزایش «پرتفوی مسدود».`);
    return { status: "SENT", detail: `copy: clicked ${req.side} once`, clickMs };
  }

  /** Follower CLOSE: ONE click on «بستن معامله» in the follower's own row (side + volume + entry price). */
  async requestCopyClose(req: CopyCloseRequest, hiResNow: () => number): Promise<CopyActuationResult> {
    const c = this.copierCheck();
    if (!c.ok) return this.copyRefuse("CLOSE", c.why);
    if (this.sentCopyCloses.has(req.copyId)) {
      this.d.log("error", "COPY_DUPLICATE", `درخواست دوم بستن کپی ${req.copyId} کلیک نشد.`);
      return { status: "UNKNOWN", detail: "duplicate copy close — never clicked twice", clickMs: null };
    }
    const r = resolveTradeClose(this.d.doc, this.d.tradeClose(), { side: req.side, volume: req.volume, entryPrice: req.entryPrice });
    if (!r.ok) return this.copyRefuse("CLOSE", `ردیف کپی پیدا نشد: ${TRADE_CLOSE_STATUS_FA[r.status]}`, { candidates: r.candidates });
    const el = r.el as HTMLElement;
    const last = this.pageCheck();
    if (!last.ok) return this.copyRefuse("CLOSE", last.why);
    if (denyReason(el) !== null || !el.isConnected || isExtensionOwned(el)) return this.copyRefuse("CLOSE", "عنصر هدف تغییر کرد");
    this.sentCopyCloses.add(req.copyId);
    const clickMs = hiResNow();
    this.fire(el);
    this.d.log("info", "COPY_CLOSE_SENT", `کپی: یک کلیک «بستن معامله» در ردیف ${SIDE_TEXT[req.side]} حجم ${req.volume} قیمت ورود ${req.entryPrice} (${req.copyId}).`, { candidates: r.candidates });
    return { status: "SENT", detail: "copy: clicked trade-row close once", clickMs };
  }
}
