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
 *   7. the denylist (portfolio «بستن», «افزایش/کاهش پرتفو», «لغو سفارش») is checked on the element
 *      itself, then URL and heading are checked once more, then exactly ONE click is fired.
 * One click per request: a second request for the same trade (or the same close attempt) is never
 * clicked and answers UNKNOWN, which the engine escalates to RECOVERY_REQUIRED. There is no
 * automatic resend anywhere. Nothing here decides that a position opened or closed: only the
 * page's blocked amount does (engine, §12).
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
  /** Number of clicks fired (diagnostics/tests). */
  clicks = 0;

  constructor(private readonly d: DomActuatorDeps) {}

  /** Static blockers (no page state needed). Non-empty ⇒ arming is refused and nothing can act. */
  /** Build-level lock status (see operational-lock.ts). */
  lock(): LockStatus {
    return this.d.lockStatus ? this.d.lockStatus() : currentLockStatus(this.d.now(), hasFixtureMarker(this.d.doc));
  }

  readiness(): string[] {
    const r: string[] = [];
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

  /** Writes a number into a calibrated SITE input the way a user edit would be seen by the page (PRICE_LEVELS mode only). */
  private writeInput(field: "tpInput" | "slInput", value: number): Check {
    const fp = this.d.controls()[field];
    if (validateControl(this.d.doc, field, fp) !== "OK" || !fp) return no(`${field} معتبر نیست`);
    const el = this.d.doc.querySelector(fp.selector);
    if (!el || el.tagName !== "INPUT" || isExtensionOwned(el) || !inOrderCard(this.d.doc, el)) return no(`${field} خارج از کارت «ثبت سفارش»`);
    const input = el as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input) as object, "value")?.set;
    if (!setter) return no(`${field}: امکان نوشتن نیست`);
    setter.call(input, String(value));
    const WinEvent = (this.d.win as Window & typeof globalThis).Event;
    input.dispatchEvent(new WinEvent("input", { bubbles: true }));
    input.dispatchEvent(new WinEvent("change", { bubbles: true }));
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
}
