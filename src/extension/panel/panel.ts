/**
 * Persian RTL panel (read-only phase). Rendered inside a CLOSED shadow root attached to a host
 * element marked as extension-owned, so:
 *  - panel text can never be read as a site demo sign or a site price,
 *  - site CSS does not leak in.
 * Unreadable values are shown as «نامشخص», never as a fabricated zero (spec §15).
 * Phase 7: the panel never clicks the site itself. Arm/close requests go to the engine, whose
 * executor (DomPageActuator) re-checks every gate before its single click.
 */
import { EXT_HOST_ID, EXT_OWNED_ATTR, EXT_VERSION_ATTR, READ_FIELD_FA, READ_FIELDS, type ReadField } from "../content/page-reader";
import type { FeedsPublicStatus } from "../background/feeds";
import { feedLines } from "./feeds-view";
import { PANEL_CSS } from "./panel-css";
import { EXT_VERSION } from "../version";
import type { ChartData } from "../messages";
import type { LiveAnalysis } from "../../core/analysis/live";
import { CONTROL_FIELD_FA, CONTROL_FIELDS, type ControlField } from "../content/controls";
import { PROFILE_FA, PROFILE_IDS, type ProfileId, type RiskSettings } from "../../core/risk/profiles";

/** Account / risk section (spec §10, §11, §15-ج). null numbers render as «نامشخص». */
export interface RiskPanelView {
  readonly profileId: ProfileId;
  readonly usableCapital: number | null;
  readonly allowedVolume: number | null;
  readonly volumeMode: "AUTO" | "MANUAL";
  readonly bindingFa: string | null;
  readonly limits: readonly { readonly name: string; readonly value: number | null }[];
  readonly sizingFa: readonly string[];
  readonly tpslStatus: "OK" | "THIN" | "BLOCKED" | "OVERRIDDEN";
  readonly tpslFa: readonly string[];
  readonly overrideActive: boolean;
  readonly tp: number | null;
  readonly sl: number | null;
  readonly cost: number | null;
  readonly costPerVolume: number;
  readonly dailyPnl: number;
  readonly demoExecutions: number;
  readonly dailyTradeCap: number;
  readonly dryRunEntries: number;
  readonly remainingDailyLoss: number;
  readonly dailyBlocksFa: readonly string[];
  readonly tradingDay: string | null;
  readonly timeZone: string;
  readonly marginConfirmed: boolean;
  readonly pageLineValue: number | null;
  /** Current editable settings (for the settings form). */
  readonly settings: RiskSettings;
}

/** Trade machine / position section (spec §12–§15-د). */
export interface PositionPanelView {
  readonly state: string;
  readonly stateFa: string;
  readonly actuatorEnabled: boolean;
  readonly actuatorNoteFa: string;
  readonly emergency: boolean;
  readonly armed: boolean;
  readonly canArm: boolean;
  readonly lock: { readonly blockedBefore: number | null; readonly blockedSeen: number | null; readonly portfolioBefore: number | null; readonly portfolioSeen: number | null } | null;
  readonly position: {
    readonly side: "BUY" | "SELL";
    readonly volume: number;
    readonly entryPrice: number | null;
    readonly blockedBefore: number | null;
    readonly blockedAfterOpen: number | null;
    readonly expectedIncrease: number;
    readonly tp: number;
    readonly sl: number;
    readonly theoreticalNet: number | null;
    readonly closeLast: string | null;
  } | null;
  readonly canRecheckOpen: boolean;
  readonly canRecheck: boolean;
  readonly canClose: boolean;
  readonly gate: readonly { readonly label: string; readonly ok: boolean; readonly detail: string }[];
  readonly haltCausesFa: readonly string[];
  readonly latchedFa: readonly string[];
}

export type PickField = ReadField | ControlField | "tradeClose";

export interface PanelView {
  readonly botStateFa: string;
  /**
   * 1.3.1: another DaryaGold-bot build's panel is on this page (Persian warning), or null. While set, this
   * build is OBSERVE-ONLY: the actuator refuses every click and arming (dom-actuator.ts).
   */
  readonly conflictFa?: string | null;
  readonly position: PositionPanelView;
  readonly halted: boolean;
  readonly haltReasonsFa: readonly string[];
  readonly demo: { readonly verified: boolean; readonly evidence: string | null; readonly reasonFa?: string; readonly hintFa?: string | null };
  /** 1.2.1 read-only page facts (never data for a decision except the gate's own fresh reads). */
  readonly observed?: {
    readonly portfolioTypeFa: string;
    readonly portfolioTypeOk: boolean;
    readonly orderTabFa: string;
    readonly orderTabOk: boolean;
    readonly book: { readonly bestBid: number | null; readonly bestAsk: number | null; readonly widthLines: number | null; readonly dividerPrice: number | null; readonly levelStep: number | null } | null;
    readonly bookStatus: string;
  };
  readonly mazaneh: { readonly value: number | null; readonly statusFa: string; readonly ageSec: number | null };
  readonly ounce: {
    readonly value: number | null;
    readonly source: string;
    readonly updatedAtLocal: string | null;
    readonly ageSec: number | null;
    readonly freshnessFa: string;
    readonly error: string | null;
  };
  readonly account: Readonly<Record<"totalBalance" | "portfolioValue" | "blockedAmount" | "margin", number | null>>;
  readonly calibration: Readonly<Partial<Record<ReadField, boolean>>>;
  readonly controls: Readonly<Record<ControlField, string>>;
  readonly volume: number | null;
  readonly spread: number | null;
  readonly chart: ChartData | null;
  readonly analysis: LiveAnalysis | null;
  readonly risk: RiskPanelView | null;
  readonly pickingFor: PickField | null;
  /** Trade-row close button calibration status (Persian) and whether it is usable. */
  readonly tradeClose: { readonly ok: boolean; readonly statusFa: string };
  /** Static reasons why the demo executor cannot act (empty ⇒ ready; still gated per click). */
  readonly actuatorBlockersFa: readonly string[];
  readonly samplesRecorded: number;
  /** 1.1: real-time XAU source and FX status from the service worker (null = unknown). */
  readonly feeds: FeedsPublicStatus | null;
  readonly events: readonly { readonly time: string; readonly level: "info" | "warn" | "error"; readonly text: string }[];
}

export interface PanelActions {
  onStart(): void;
  onDryRun(): void;
  onArm(ack: string): void;
  onDisarm(): void;
  onRecheckOpen(): void;
  onRecheck(): void;
  onCloseRetry(): void;
  onStop(): void;
  onEmergency(): void;
  onPick(field: PickField): void;
  onSuggest(): void;
  onProfile(id: ProfileId): void;
  onDailyReset(): void;
  onAckTpSl(): void;
  onClearTpSl(): void;
  onSettings(patch: Partial<RiskSettings>): void;
}

const fa = (n: number | null, digits = 0): string =>
  n === null || !Number.isFinite(n) ? "نامشخص" : n.toLocaleString("fa-IR", { maximumFractionDigits: digits, minimumFractionDigits: 0 });

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const CONF_FA: Readonly<Record<string, string>> = {
  OK: "معتبر",
  INSUFFICIENT_DATA: "دادهٔ ناکافی",
  NOT_SIGNIFICANT: "معنادار نیست",
  UNSTABLE: "ناپایدار",
  OOS_FAILED: "رد در آزمون خارج از نمونه",
  UNCERTAIN: "عدم‌قطعیت بالا",
};

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Synchronized step chart of REAL logged data only: XAU (gold line, right axis) and Darya
 * (teal line, left axis) on one shared time axis. Points are drawn as steps between real
 * observations; nothing is interpolated, smoothed, animated or extrapolated.
 */
export function buildChart(doc: Document, c: ChartData | null, w = 330, h = 120): Element {
  const wrap = doc.createElement("div");
  wrap.className = "chart";
  if (!c || c.xau.length < 2 || c.darya.length < 2) {
    wrap.textContent = "نمودار: دادهٔ ثبت‌شدهٔ کافی در ۲ ساعت اخیر وجود ندارد (هیچ دادهٔ ساختگی نمایش داده نمی‌شود).";
    return wrap;
  }
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.setAttribute("width", "100%");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "نمودار هم‌زمان اونس و مظنه از داده‌های ثبت‌شده");
  const x = (t: number) => ((t - c.fromT) / Math.max(1, c.toT - c.fromT)) * (w - 4) + 2;
  const line = (pts: readonly (readonly [number, number])[], cls: string) => {
    const vs = pts.map((p) => p[1]);
    const lo = Math.min(...vs);
    const hi = Math.max(...vs);
    const y = (v: number) => h - 14 - ((v - lo) / Math.max(1e-9, hi - lo)) * (h - 28);
    let d = "";
    pts.forEach((p, i) => {
      const px = x(Math.max(p[0], c.fromT)).toFixed(1);
      const py = y(p[1]).toFixed(1);
      if (i === 0) d += `M${px},${py}`;
      else d += `H${px}V${py}`; // step: hold the previous value until the next real observation
    });
    const path = doc.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", cls);
    path.setAttribute("fill", "none");
    svg.appendChild(path);
    return { lo, hi };
  };
  const xr = line(c.xau, "lx");
  const dr = line(c.darya, "ld");
  wrap.appendChild(svg);
  const leg = doc.createElement("div");
  leg.className = "legend";
  leg.textContent = `اونس ${fa(xr.lo, 2)}–${fa(xr.hi, 2)} · مظنه ${fa(dr.lo)}–${fa(dr.hi)} · ${fa(c.xau.length)}/${fa(c.darya.length)} نقطهٔ واقعی`;
  wrap.appendChild(leg);
  return wrap;
}

export class Panel {
  private host: HTMLElement | null = null;
  private root: ShadowRoot | null = null;
  private body: HTMLElement | null = null;
  private lastView: PanelView | null = null;
  private pending = false;
  /** Unsaved user edits of panel fields (by data-k), kept across periodic renders until saved. */
  private readonly dirty = new Map<string, string | boolean>();

  constructor(
    private readonly doc: Document,
    private readonly actions: PanelActions,
    /** 1.3.1: per-instance host id (version + extension id + random token); never another build's id. */
    readonly hostId: string = EXT_HOST_ID,
  ) {}

  /**
   * Idempotent: (re)attaches exactly one host of THIS instance. 1.3.1: only an element with this instance's
   * own id is ever removed (a stale copy of itself); panels of other builds/extensions are never touched.
   */
  mount(): void {
    for (const e of Array.from(this.doc.querySelectorAll(`[id="${this.hostId}"]`))) if (e !== this.host) e.remove();
    if (this.host && this.host.isConnected) return;
    if (!this.host) {
      const host = this.doc.createElement("div");
      host.id = this.hostId;
      host.setAttribute(EXT_OWNED_ATTR, "panel");
      host.setAttribute(EXT_VERSION_ATTR, EXT_VERSION);
      const root = host.attachShadow({ mode: "closed" });
      const style = this.doc.createElement("style");
      style.textContent = PANEL_CSS;
      root.appendChild(style);
      const body = el(this.doc, "div", "p");
      body.dir = "rtl";
      body.lang = "fa";
      const remember = (e: Event) => {
        const t = e.target as HTMLInputElement | HTMLSelectElement | null;
        const k = t?.getAttribute?.("data-k");
        if (!t || !k) return;
        this.dirty.set(k, t instanceof (this.doc.defaultView ?? globalThis).HTMLInputElement && t.type === "checkbox" ? t.checked : t.value);
      };
      body.addEventListener("input", remember, true);
      body.addEventListener("change", remember, true);
      // A deferred render (user was typing) is drawn once focus leaves the field for something outside the panel body.
      body.addEventListener("focusout", (e) => {
        const next = (e as FocusEvent).relatedTarget as Node | null;
        if (next && body.contains(next)) return;
        setTimeout(() => {
          if (this.pending && this.lastView) this.render(this.lastView);
        }, 0);
      });
      root.appendChild(body);
      this.host = host;
      this.root = root;
      this.body = body;
    }
    (this.doc.body ?? this.doc.documentElement).appendChild(this.host);
    if (this.lastView) this.render(this.lastView);
  }

  unmount(): void {
    this.host?.remove();
  }

  /** This instance's host element (null before the first mount). */
  get hostElement(): HTMLElement | null {
    return this.host;
  }

  get isMounted(): boolean {
    return !!this.host && this.host.isConnected;
  }

  /** For tests only: the closed shadow root is otherwise unreachable from the page. */
  get shadowForTests(): ShadowRoot | null {
    return this.root;
  }

  /**
   * Bot controls and position (spec §15-د). Arm and close requests go to the engine; only the
   * DomPageActuator can act on the site, after re-checking every gate before its single click.
   */
  private controlSection(P: PositionPanelView): HTMLElement {
    const d = this.doc;
    const box = el(d, "div", "ctl");
    box.append(el(d, "h4", "", "کنترل ربات"));
    const st = el(d, "div", P.emergency || P.state === "HALTED" || P.state === "RECOVERY_REQUIRED" || P.state === "UNKNOWN" ? "state bad" : P.state === "STOPPED" ? "state warn" : "state ok");
    st.append(el(d, "span", "", `ماشین حالت: ${P.stateFa} (${P.state})${P.emergency ? " · توقف اضطراری فعال" : ""}`));
    box.append(st);
    if (!P.actuatorEnabled) box.append(el(d, "div", "noop", `⛔ اجرای دمو آماده نیست: ${P.actuatorNoteFa} — فعال‌سازی دمو رد می‌شود و هیچ کلیکی روی سایت انجام نمی‌شود.`));
    else box.append(el(d, "div", "state warn", "اجراکنندهٔ دمو آماده است: فقط پس از فعال‌سازی صریح، با برقراری همهٔ ۱۰ شرط درست پیش از هر کلیک، یک کلیک در هر اقدام و فقط در بازار دموی مظنه. نتیجه فقط از روی «پرتفوی مسدود» صفحه تأیید می‌شود."));
    const row = el(d, "div", "actions");
    const btn = (text: string, cls: string, fn: () => void, enabled = true) => {
      const x = el(d, "button", cls, text);
      x.type = "button";
      if (!enabled) x.disabled = true;
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        fn();
      });
      row.append(x);
      return x;
    };
    btn("شروع پایش", "go", () => this.actions.onStart());
    btn("اجرای خشک (پیش‌فرض)", "go", () => this.actions.onDryRun());
    btn("توقف", "", () => this.actions.onStop());
    btn("توقف اضطراری", "danger", () => this.actions.onEmergency());
    box.append(row);
    const arm = el(d, "div", "actions");
    if (P.armed) {
      const x = el(d, "button", "", "غیرفعال‌سازی دمو (بازگشت به اجرای خشک)");
      x.type = "button";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        this.actions.onDisarm();
      });
      arm.append(x);
    } else {
      const ack = el(d, "input", "ack");
      ack.type = "text";
      ack.setAttribute("placeholder", "برای فعال‌سازی «دمو» را تایپ کنید");
      ack.setAttribute("aria-label", "تأیید فعال‌سازی دمو");
      ack.setAttribute("data-k", "ack");
      const x = el(d, "button", "danger", P.actuatorEnabled ? "فعال‌سازی صریح اجرای خودکار در دمو (فقط دمو)" : `فعال‌سازی صریح اجرای خودکار در دمو — آماده نیست`);
      x.type = "button";
      if (!P.canArm) x.disabled = true;
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        this.dirty.delete("ack");
        this.actions.onArm(ack.value);
      });
      arm.append(ack, x);
    }
    box.append(arm);
    const rec = el(d, "div", "actions");
    const rb = (text: string, cls: string, fn: () => void, enabled: boolean) => {
      const x = el(d, "button", cls, text);
      x.type = "button";
      if (!enabled) x.disabled = true;
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        fn();
      });
      rec.append(x);
    };
    rb("بررسی دوبارهٔ بازشدن از روی صفحه", P.canRecheckOpen ? "danger" : "", () => this.actions.onRecheckOpen(), P.canRecheckOpen);
    rb("بررسی دوبارهٔ وضعیت موقعیت", "", () => this.actions.onRecheck(), P.canRecheck);
    rb(P.actuatorEnabled ? "بستن کنترل‌شده / تلاش مجدد کنترل‌شده (یک کلیک)" : "بستن کنترل‌شده — اجراکننده آماده نیست", "", () => this.actions.onCloseRetry(), P.canClose);
    box.append(rec);
    if (P.lock) box.append(el(d, "div", "state bad", `ورود قبلی از روی صفحه تأیید نشد: مسدود ${fa(P.lock.blockedBefore)} → ${fa(P.lock.blockedSeen)}، پرتفو ${fa(P.lock.portfolioBefore)} → ${fa(P.lock.portfolioSeen)}. معاملهٔ تازه متوقف است.`));
    if (P.position) {
      const q = P.position;
      const g = el(d, "div", "grid");
      const c = (label: string, value: string) => {
        const k = el(d, "div", "card small");
        k.append(el(d, "small", "", label), el(d, "div", "mid", value));
        g.append(k);
      };
      c("جهت / حجم", `${q.side === "BUY" ? "خرید" : "فروش"} / ${fa(q.volume, 1)}`);
      c("قیمت ورود نمایشی", fa(q.entryPrice));
      c("مسدود پیش → پس از ورود", `${fa(q.blockedBefore)} → ${fa(q.blockedAfterOpen)} (انتظار +${fa(q.expectedIncrease)})`);
      c("حد سود / حد ضرر (داخلی، تضمینی نیست)", `${fa(q.tp)} / ${fa(q.sl)}`);
      c("سود خالص نظری لحظه‌ای", fa(q.theoreticalNet));
      c("آخرین وضعیت درخواست بستن", q.closeLast ?? "—");
      box.append(el(d, "h4", "", "موقعیت (مرجع حقیقت: مبلغ مسدود صفحه)"), g);
    }
    if (P.latchedFa.length || P.haltCausesFa.length) {
      const ul = el(d, "ul", "reasons");
      for (const x of P.latchedFa) ul.append(el(d, "li", "", `قفل: ${x}`));
      for (const x of P.haltCausesFa) if (!P.latchedFa.includes(x)) ul.append(el(d, "li", "", `ورود ممنوع: ${x}`));
      box.append(ul);
    }
    if (P.gate.length) {
      const gd = el(d, "details", "cal");
      gd.append(el(d, "summary", "", `دروازهٔ ۱۰ شرطی پیش از اقدام: ${P.gate.filter((x) => x.ok).length}/۱۰`));
      const ul = el(d, "ul", "gate");
      for (const x of P.gate) ul.append(el(d, "li", x.ok ? "ok" : "bad", `${x.ok ? "✓" : "✗"} ${x.label}${x.ok ? "" : ` — ${x.detail}`}`));
      gd.append(ul);
      box.append(gd);
    }
    return box;
  }

  /** Settings form (extension-owned inputs inside the closed shadow root; never site inputs). Values are validated by RiskBook before saving. */
  private settingsForm(st: RiskSettings): HTMLElement {
    const d = this.doc;
    const box = el(d, "details", "cal");
    box.append(el(d, "summary", "", "تنظیمات ریسک و حجم"));
    const p = st.profiles[st.profileId];
    const fields: { key: string; label: string; value: string; type?: string }[] = [
      { key: "manualVolume", label: "حجم دستی (خالی = خودکار)", value: st.volumeMode === "MANUAL" && st.manualVolume !== null ? String(st.manualVolume) : "" },
      { key: "tp", label: `حد سود خالص حجم ۱ (${PROFILE_FA[p.id]})`, value: String(p.takeProfitToman) },
      { key: "sl", label: `حد ضرر خالص حجم ۱ (${PROFILE_FA[p.id]})`, value: String(p.stopLossToman) },
      { key: "dailyTradeCap", label: "سقف تعداد معاملات واقعی دمو در روز", value: String(st.dailyTradeCap) },
      { key: "dailyLossCapToman", label: "سقف زیان روزانه (تغییر واقعی پرتفو، تومان)", value: String(st.dailyLossCapToman) },
      { key: "cooldownMin", label: "دورهٔ آرامش (دقیقه)", value: String(st.cooldownMs / 60_000) },
      { key: "maxHoldMin", label: "حداکثر مدت نگهداری (دقیقه)", value: String(st.maxHoldMs / 60_000) },
      { key: "tz", label: "منطقهٔ زمانی روز معاملاتی (IANA)", value: st.tradingDayTimeZone, type: "text" },
    ];
    const inputs = new Map<string, HTMLInputElement>();
    for (const f of fields) {
      const row = el(d, "label", "row");
      row.append(el(d, "small", "", f.label));
      const inp = el(d, "input");
      inp.type = f.type ?? "text";
      inp.setAttribute("value", f.value);
      inp.setAttribute("inputmode", f.type === "text" ? "text" : "decimal");
      inp.setAttribute("data-k", `set.${f.key}`);
      row.append(inp);
      inputs.set(f.key, inp);
      box.append(row);
    }
    const mrow = el(d, "label", "row");
    const mc = el(d, "input");
    mc.type = "checkbox";
    mc.setAttribute("data-k", "set.marginConfirm");
    if (st.marginIsPerUnitConfirmed) mc.setAttribute("checked", "");
    mrow.append(mc, el(d, "small", "", " تأیید می‌کنم «وجه تضمین» صفحه مبلغ لازم برای «حجم ۱» است (خودم روی صفحهٔ واقعی بررسی کرده‌ام)."));
    box.append(mrow);
    const prow = el(d, "label", "row");
    const pc = el(d, "input");
    pc.type = "checkbox";
    pc.className = "owner-permission";
    pc.setAttribute("data-k", "set.ownerPermission");
    if (st.ownerPermissionDeclared) pc.setAttribute("checked", "");
    prow.append(pc, el(d, "small", "", " اعلام مالک (USER_DECLARED): اجازهٔ کتبی پشتیبانی دریاگلد را دارم. این تیک سند مجوز نیست و به‌تنهایی هیچ کلیکی را فعال نمی‌کند: کلیک عملیاتی تا ثبت رکورد مجوز کتبی در مخزن (permission/WRITTEN_PERMISSION.json) و ساخت دوباره در سطح ساخت قفل است."));
    box.append(prow);
    const sel = (cls: string, label: string, opts: readonly (readonly [string, string])[], cur: string): HTMLSelectElement => {
      const row = el(d, "label", "row");
      row.append(el(d, "small", "", label));
      const x = el(d, "select", cls);
      x.setAttribute("data-k", `set.${cls}`);
      for (const [v, t] of opts) {
        const o = el(d, "option", "", t);
        o.setAttribute("value", v);
        if (v === cur) o.setAttribute("selected", "");
        x.append(o);
      }
      row.append(x);
      box.append(row);
      return x;
    };
    const ac = sel("after-close", "پس از بسته‌شدن تأییدشدهٔ معامله (تصمیم مالک هنوز اعلام نشده)", [["DRY_RUN", "بازگشت به اجرای خشک (پیش‌فرض، امن‌تر)"], ["STAY_ARMED", "ماندن در حالت دموی فعال (با دورهٔ آرامش)"]], st.afterClose);
    const tm = sel("page-tpsl", "حد سود/ضرر در فیلدهای سایت", [["OFF", "دست نزن (پیش‌فرض؛ حد سود/ضرر فقط داخلی)"], ["PRICE_LEVELS", "نوشتن سطح قیمت (معنای فیلد تأیید نشده)"]], st.pageTpSlMode);
    const save = el(d, "button", "go", "ذخیرهٔ تنظیمات");
    save.type = "button";
    save.addEventListener("click", (e) => {
      e.stopPropagation();
      const num = (k: string) => {
        const raw = (inputs.get(k)?.value ?? "").replace(/[٬,\s]/g, "").replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0));
        return raw === "" ? null : Number(raw);
      };
      const mv = num("manualVolume");
      const tp = num("tp");
      const sl = num("sl");
      const patch: Partial<RiskSettings> = {
        volumeMode: mv === null ? "AUTO" : "MANUAL",
        manualVolume: mv,
        dailyTradeCap: num("dailyTradeCap") ?? Number.NaN,
        dailyLossCapToman: num("dailyLossCapToman") ?? Number.NaN,
        cooldownMs: (num("cooldownMin") ?? Number.NaN) * 60_000,
        maxHoldMs: (num("maxHoldMin") ?? Number.NaN) * 60_000,
        tradingDayTimeZone: (inputs.get("tz")?.value ?? "").trim(),
        marginIsPerUnitConfirmed: mc.checked,
        ownerPermissionDeclared: pc.checked,
        afterClose: ac.value === "STAY_ARMED" ? "STAY_ARMED" : "DRY_RUN",
        pageTpSlMode: tm.value === "PRICE_LEVELS" ? "PRICE_LEVELS" : "OFF",
        profiles: { ...st.profiles, [p.id]: { ...p, takeProfitToman: tp ?? Number.NaN, stopLossToman: sl ?? Number.NaN } },
      };
      for (const k of Array.from(this.dirty.keys())) if (k.startsWith("set.")) this.dirty.delete(k);
      this.actions.onSettings(patch);
    });
    box.append(save, el(d, "p", "hint", "مقادیر پیش‌فرض فقط برای آزمایش‌اند و بهینه یا سودآور نیستند. تغییر حد سود/ضرر تأیید آگاهانهٔ قبلی را باطل می‌کند."));
    return box;
  }

  render(v: PanelView): void {
    this.lastView = v;
    const d = this.doc;
    const b = this.body;
    if (!b) return;
    // While the user is typing in a panel field (settings, «دمو» acknowledgement), do not rebuild:
    // the periodic render would wipe what they typed. The pending view is drawn on focus-out.
    const ae = this.root?.activeElement ?? null;
    const typing = !!ae && b.contains(ae) && (ae.tagName === "TEXTAREA" || (ae.tagName === "INPUT" && !["checkbox", "radio", "button", "submit"].includes((ae as HTMLInputElement).type)));
    if (typing) {
      this.pending = true;
      return;
    }
    this.pending = false;
    // Keep the open/closed state of collapsible sections across renders.
    const key = (t: string | null) => (t ?? "").split(/[:：]/)[0]?.trim() ?? "";
    const openKeys = new Set(Array.from(b.querySelectorAll("details[open] > summary")).map((x) => key(x.textContent)));
    b.replaceChildren();
    queueMicrotask(() => {
      for (const sm of Array.from(b.querySelectorAll("details > summary"))) if (openKeys.has(key(sm.textContent))) sm.parentElement?.setAttribute("open", "");
      // Re-apply what the user changed but has not saved yet (checkboxes, selects, fields).
      for (const f of Array.from(b.querySelectorAll("[data-k]"))) {
        const k = f.getAttribute("data-k") ?? "";
        if (!this.dirty.has(k)) continue;
        const v = this.dirty.get(k);
        // Fresh elements: their attributes are their current state (no property writes, see safety.test.ts).
        if (f.tagName === "INPUT" && f.getAttribute("type") === "checkbox") {
          if (v === true) f.setAttribute("checked", "");
          else f.removeAttribute("checked");
        } else if (f.tagName === "SELECT" && typeof v === "string") {
          for (const o of Array.from(f.querySelectorAll("option"))) {
            if (o.getAttribute("value") === v) o.setAttribute("selected", "");
            else o.removeAttribute("selected");
          }
        } else if (typeof v === "string") f.setAttribute("value", v);
      }
    });

    const head = el(d, "div", "head");
    head.append(el(d, "b", "title", `ربات تأخیر مظنه — دریاگلد ${EXT_VERSION}`), el(d, "span", "badge", `فقط دمو · نسخهٔ ${EXT_VERSION}`));
    b.append(head);
    if (v.conflictFa) {
      const cf = el(d, "div", "state bad conflict");
      cf.append(el(d, "b", "", "⚠ نسخه‌ی قدیمی‌تر افزونه هم فعال است؛ آن را حذف یا غیرفعال کنید"), el(d, "br"), el(d, "span", "", v.conflictFa));
      b.append(cf);
    }

    const state = el(d, "div", v.halted ? "state bad" : "state ok");
    state.append(el(d, "span", "", `وضعیت: ${v.botStateFa}`));
    b.append(state);
    if (v.haltReasonsFa.length) {
      const ul = el(d, "ul", "reasons");
      for (const r of v.haltReasonsFa) ul.append(el(d, "li", "", r));
      b.append(ul);
    }

    const grid = el(d, "div", "grid");
    const card = (label: string, value: string, sub: string, cls = "") => {
      const c = el(d, "div", `card ${cls}`);
      c.append(el(d, "small", "", label), el(d, "div", "big", value), el(d, "small", "", sub));
      grid.append(c);
    };
    card(
      "اونس جهانی (XAU/USD)",
      fa(v.ounce.value, 2),
      `${v.ounce.freshnessFa} · ${v.ounce.updatedAtLocal ? `انتشار ${v.ounce.updatedAtLocal}` : "زمان انتشار نامشخص"}${v.ounce.ageSec !== null ? ` · عمر ${fa(v.ounce.ageSec)} ث` : ""}`,
      v.ounce.freshnessFa === "تازه" ? "" : "warn",
    );
    card("مظنهٔ دریاگلد", fa(v.mazaneh.value), `${v.mazaneh.statusFa}${v.mazaneh.ageSec !== null ? ` · ${fa(v.mazaneh.ageSec)} ث پیش` : ""}`, v.mazaneh.value === null ? "warn" : "");
    const L = v.analysis?.lag;
    card(
      "تأخیر برآوردی",
      L && L.lagSec !== null ? `${fa(L.lagSec, 1)} ث` : "نامشخص",
      L ? `${CONF_FA[L.confidence] ?? L.confidence}${L.intervalSec ? ` · بازه ${fa(L.intervalSec[0], 0)}–${fa(L.intervalSec[1], 0)} ث` : ""} · ${fa(L.validEvents)} رویداد معتبر` : "هنوز تحلیلی انجام نشده",
      L && L.confidence === "OK" ? "" : "off",
    );
    card("نشانهٔ دمو", v.demo.verified ? "تأیید شد" : "تأیید نشد", v.demo.hintFa ? `${v.demo.reasonFa ?? ""} — ${v.demo.hintFa}` : v.demo.evidence ? `شاهد: «${v.demo.evidence}»` : v.demo.reasonFa ?? "از DOM سایت", v.demo.verified ? "" : "warn");
    if (v.observed) {
      const o = v.observed;
      card("نوع پرتفو (صفحه)", o.portfolioTypeOk ? "یک واحدی" : "ورود ممنوع", o.portfolioTypeFa, o.portfolioTypeOk ? "" : "warn");
      card("زبانهٔ ثبت سفارش", o.orderTabOk ? "سریع" : "اقدام ممنوع", o.orderTabFa, o.orderTabOk ? "" : "warn");
      card(
        "دفتر سفارش (مشاهده‌ای)",
        o.book && o.book.widthLines !== null ? `${fa(o.book.widthLines)} خط` : "نامشخص",
        o.book ? `خرید ${fa(o.book.bestBid)} / فروش ${fa(o.book.bestAsk)} · OBSERVED_ORDER_BOOK، قابل‌اجرا تأیید نشده؛ هزینهٔ مدل تغییر نکرد` : `وضعیت ${o.bookStatus}`,
        "off",
      );
    }
    b.append(grid);
    b.append(el(d, "div", "src", `منبع اونس فعلی: ${v.ounce.source}${v.ounce.source.startsWith("gold-api") ? " — HTTP حدود ۳۰ ثانیه‌ای؛ برای تأخیرهای چندثانیه‌ای کافی نیست و عملیاتی نیست." : ""}${v.ounce.error ? ` خطا: ${v.ounce.error}` : ""}`));
    // 1.1 §13 part 1 (XAU source) and part 4 (FX): honest states, never "live" without measured quality.
    const fl = feedLines(v.feeds);
    for (const sec of fl) {
      b.append(el(d, "h4", "", sec.title));
      const ul = el(d, "ul", `reasons ${sec.ok ? "ok" : "warn"}`);
      for (const line of sec.lines) ul.append(el(d, "li", "", line));
      for (const lk of sec.links ?? []) {
        const li = el(d, "li", "");
        const a = el(d, "a", "", lk.text);
        a.setAttribute("href", lk.url);
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener noreferrer");
        li.append(a);
        ul.append(li);
      }
      b.append(ul);
    }

    b.append(el(d, "h4", "", "نمودار هم‌زمان (۲ ساعت اخیر، فقط دادهٔ ثبت‌شده)"), buildChart(d, v.chart));
    const an = v.analysis;
    const op = el(d, "div", "grid");
    const opc = (label: string, value: string, cls = "") => {
      const c = el(d, "div", `card small ${cls}`);
      c.append(el(d, "small", "", label), el(d, "div", "mid", value));
      op.append(c);
    };
    opc("فاصلهٔ ارزش منصفانه", an?.fair ? `${fa(an.fair.residualLines, 1)} خط` : "نامشخص");
    opc("حرکت باقی‌ماندهٔ برآوردی", an?.fair ? `${fa(an.fair.remainingLines, 1)} خط` : "نامشخص");
    opc("هزینهٔ رفت‌وبرگشت", an ? `${fa(an.decision.costLines, 1)} خط` : "نامشخص");
    opc("حاشیهٔ اطمینان", an ? `${fa(an.decision.safetyMarginLines)} خط` : "نامشخص");
    opc("سود خالص مورد انتظار", an?.decision.expectedNetLines != null ? `${fa(an.decision.expectedNetLines, 1)} خط` : "نامشخص");
    opc("جهت (فقط شبیه‌سازی)", an?.decision.direction ? (an.decision.direction === "BUY" ? "خرید" : "فروش") : "بدون سیگنال", an?.decision.direction ? "" : "off");
    opc("اسپرد نمایش‌داده‌شده", v.spread === null ? "نامشخص" : `${fa(v.spread)} خط`);
    opc("مدت اعتبار سیگنال", an?.decision.expiresAtUtcMs ? new Date(an.decision.expiresAtUtcMs).toLocaleTimeString("fa-IR") : "—");
    b.append(el(d, "h4", "", "فرصت معاملاتی — فقط اجرای خشک، بدون کلیک"), op);
    if (an) {
      const notes = el(d, "ul", "reasons");
      for (const r of [...an.decision.rejectionsFa.map((x) => `رد: ${x}`), ...an.lag.reasonsFa, ...(an.fair?.fxMissing ? ["نرخ ارز ورودی مدل نیست (گزارش‌شده)."] : []), ...an.qualityWarningsFa].slice(0, 8)) notes.append(el(d, "li", "", r));
      b.append(notes);
      // 1.2: delay decomposition with intervals and the resolution floor (never presented as exact).
      const D = (an as { delays?: LiveAnalysis["delays"] }).delays;
      const sec = (ms: number | null | undefined, dg = 1) => (ms === null || ms === undefined ? "نامشخص" : `${fa(ms / 1000, dg)} ث`);
      const ci = (c: readonly [number, number] | null | undefined) => (c ? ` (بازهٔ ۹۰٪: ${sec(c[0])} تا ${sec(c[1])})` : " (بازه: دادهٔ ناکافی)");
      const dl = el(d, "ul", "reasons");
      if (D) for (const line of [
        `تأخیر واکنش مشاهده‌شده (نیم‌واکنش): ${sec(D.observedReactionDelay.halfReactionMs)}${ci(D.observedReactionDelay.halfReactionCiMs)}`,
        `اولین واکنش هم‌جهت پس از انتشار اونس (میانه): ${sec(D.observedReactionDelay.firstReaction.medianMs)}${ci(D.observedReactionDelay.firstReaction.ciMs)} · ${fa(D.observedReactionDelay.firstReaction.n)} رویداد`,
        `تأخیر منبع اونس (دریافت − انتشار): ${sec(D.feedDelay.medianMs, 2)}${ci(D.feedDelay.ciMs)}`,
        `تأخیر قابل‌استفاده پس از دریافت: ${sec(D.actionableDelay.estimateMs)}${ci(D.actionableDelay.ciMs)}`,
        `کف وضوح: اونس ${sec(D.xauResolutionFloorMs, 2)} · مشاهدهٔ صفحه ${sec(D.siteObservationFloorMs, 2)} — تأخیر کوتاه‌تر از ${sec(D.combinedFloorMs, 2)} قابل‌تشخیص نیست.`,
        D.exactnessFa,
      ]) dl.append(el(d, "li", "", line));
      if (D) b.append(el(d, "h4", "", "تجزیهٔ تأخیر (برآورد با عدم‌قطعیت)"), dl);
      b.append(el(d, "div", "src", `وضوح اونس: انتشار هر ${fa(an.lag.publicationCadenceSec, 0)} ث، انحراف معیار کوانتیزه ${fa(an.lag.quantizationSdSec, 1)} ث، تأخیر رسیدن ${fa(an.lag.deliveryDelaySec, 1)} ث · ردیف‌ها: اونس ${fa(an.ounceRows)}، مظنه ${fa(an.mazanehRows)}`));
    }

    const acc = el(d, "div", "grid");
    const accLabels: Record<keyof PanelView["account"], string> = {
      totalBalance: "موجودی کل (مبنای ریسک نیست)",
      portfolioValue: "ارزش پرتفو (مبنای همهٔ محاسبات)",
      blockedAmount: "مبلغ مسدود",
      margin: "وجه تضمین (هر واحد حجم — تأییدنشده)",
    };
    for (const k of Object.keys(accLabels) as (keyof PanelView["account"])[]) {
      const c = el(d, "div", "card small");
      c.append(el(d, "small", "", accLabels[k]), el(d, "div", "mid", fa(v.account[k])));
      acc.append(c);
    }
    const R = v.risk;
    if (R) {
      const rc = (label: string, value: string, cls = "") => {
        const c = el(d, "div", `card small ${cls}`);
        c.append(el(d, "small", "", label), el(d, "div", "mid", value));
        acc.append(c);
      };
      rc("سرمایهٔ قابل‌استفاده (پرتفو − مسدود)", fa(R.usableCapital));
      rc(`حجم مجاز (${R.volumeMode === "AUTO" ? "خودکار" : "دستی"})`, R.allowedVolume === null ? "مجاز نیست" : fa(R.allowedVolume, 1), R.allowedVolume === null ? "warn" : "");
      rc("سود/زیان واقعی امروز (تغییر پرتفو)", fa(R.dailyPnl), R.dailyPnl < 0 ? "warn" : "");
      rc("معاملات واقعی دمو امروز", `${fa(R.demoExecutions)} از ${fa(R.dailyTradeCap)}`);
      rc("اجرای خشک امروز (جدا)", fa(R.dryRunEntries), "off");
      rc("زیان مجاز باقی‌ماندهٔ امروز", fa(R.remainingDailyLoss));
    }
    b.append(el(d, "h4", "", "وضعیت حساب و ریسک"), acc);
    if (R) {
      const prof = el(d, "div", "actions");
      prof.append(el(d, "small", "", "پروفایل:"));
      for (const id of PROFILE_IDS) {
        const x = el(d, "button", id === R.profileId ? "set" : "", PROFILE_FA[id]);
        x.type = "button";
        x.addEventListener("click", (e) => {
          e.stopPropagation();
          this.actions.onProfile(id);
        });
        prof.append(x);
      }
      b.append(prof);
      b.append(
        el(
          d,
          "div",
          "src",
          `محدودیت‌ها: ${R.limits.map((l) => `${l.name} ${fa(l.value, 1)}`).join(" · ")}${R.bindingFa ? ` — محدودکننده: ${R.bindingFa}` : ""} · روز معاملاتی ${R.tradingDay ?? "نامشخص"} (${R.timeZone}) · مقدار هر خط در صفحه ${fa(R.pageLineValue)} (مدل: ${fa(23_000)})`,
        ),
      );
      const tp = el(d, "div", R.tpslStatus === "BLOCKED" ? "state bad" : R.tpslStatus === "OK" ? "state ok" : "state warn");
      tp.append(
        el(
          d,
          "span",
          "",
          `حد سود ${fa(R.tp)} / حد ضرر ${fa(R.sl)} / هزینهٔ رفت‌وبرگشت ${fa(R.cost)} تومان (حجم ۱: هزینه ${fa(R.costPerVolume)}) — ${R.tpslStatus === "OK" ? "سازگار با هزینه" : R.tpslStatus === "THIN" ? "هشدار: حاشیهٔ ناکافی" : R.tpslStatus === "OVERRIDDEN" ? "ناسازگار، با تأیید آگاهانهٔ کاربر" : "ناسازگار با هزینه — ورود ممنوع"}`,
        ),
      );
      b.append(tp);
      const notes = [...R.tpslFa, ...R.sizingFa.map((x) => `حجم: ${x}`), ...R.dailyBlocksFa.map((x) => `روزانه: ${x}`), ...(R.marginConfirmed ? [] : ["معنای «وجه تضمین» صفحه (هر واحد حجم) هنوز تأیید نشده است؛ هیچ اجرایی مجاز نیست."])];
      if (notes.length) {
        const ul = el(d, "ul", "reasons");
        for (const n of notes) ul.append(el(d, "li", "", n));
        b.append(ul);
      }
      const ra = el(d, "div", "actions");
      const rb = (text: string, cls: string, fn: () => void) => {
        const x = el(d, "button", cls, text);
        x.type = "button";
        x.addEventListener("click", (e) => {
          e.stopPropagation();
          fn();
        });
        ra.append(x);
      };
      if (R.tpslStatus === "BLOCKED") rb("تأیید آگاهانه و مستقل حد سود/ضرر ناسازگار", "danger", () => this.actions.onAckTpSl());
      if (R.overrideActive) rb("لغو تأیید حد سود/ضرر", "", () => this.actions.onClearTpSl());
      rb("بازنشانی شمارندهٔ روزانه (تاریخچه حفظ می‌شود)", "", () => this.actions.onDailyReset());
      b.append(ra);
      b.append(this.settingsForm(R.settings));
    }

    b.append(this.controlSection(v.position));

    const cal = el(d, "details", "cal");
    cal.append(el(d, "summary", "", "کالیبراسیون عناصر خواندنی"));
    const pickLabel = v.pickingFor === null ? null : v.pickingFor === "tradeClose" ? "دکمهٔ بستن معامله داخل ردیف «معاملات باز»" : (CONTROL_FIELDS as readonly string[]).includes(v.pickingFor) ? CONTROL_FIELD_FA[v.pickingFor as ControlField] : READ_FIELD_FA[v.pickingFor as ReadField];
    cal.append(el(d, "p", "hint", pickLabel ? `روی «${pickLabel}» در صفحه کلیک کنید (کلیک به سایت نمی‌رسد؛ Esc برای لغو).` : "دکمه را بزنید و سپس روی همان عنصر در صفحهٔ سایت کلیک کنید."));
    const sug = el(d, "button", "go", "پیشنهاد خودکار از برچسب‌های صفحه (با اعتبارسنجی)");
    sug.type = "button";
    sug.addEventListener("click", (e) => {
      e.stopPropagation();
      this.actions.onSuggest();
    });
    cal.append(sug);
    const picks = el(d, "div", "picks");
    for (const f of READ_FIELDS) {
      const x = el(d, "button", v.calibration[f] ? "set" : "", `${READ_FIELD_FA[f]} ${v.calibration[f] ? "✓" : "—"}`);
      x.type = "button";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        this.actions.onPick(f);
      });
      picks.append(x);
    }
    cal.append(picks);
    cal.append(el(d, "p", "hint", "عناصر کنترلی — هنگام کالیبراسیون کلیک به سایت نمی‌رسد؛ فقط اجراکنندهٔ دمو، پس از همهٔ شرط‌ها و اعتبارسنجی دوباره درست پیش از کلیک، از آن‌ها استفاده می‌کند:"));
    const ctl = el(d, "div", "picks");
    for (const f of CONTROL_FIELDS) {
      const ok = v.controls[f] === "معتبر";
      const x = el(d, "button", ok ? "set" : "", `${CONTROL_FIELD_FA[f]}: ${v.controls[f]}`);
      x.type = "button";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        this.actions.onPick(f);
      });
      ctl.append(x);
    }
    cal.append(ctl);
    const tc = el(d, "button", v.tradeClose.ok ? "set" : "danger", `بستن معامله در ردیف «معاملات باز»: ${v.tradeClose.statusFa}`);
    tc.type = "button";
    tc.addEventListener("click", (e) => {
      e.stopPropagation();
      this.actions.onPick("tradeClose");
    });
    cal.append(tc, el(d, "p", "hint", "این دکمه هرگز خودکار پیشنهاد نمی‌شود. فقط وقتی یک معاملهٔ باز دارید (که خودتان باز کرده‌اید)، زبانهٔ «معاملات باز» را باز کنید و روی دکمهٔ بستن همان ردیف بزنید. دکمهٔ «بستن» کارت «پرتفوی شما» همیشه رد می‌شود. تا این کالیبراسیون انجام نشود، ورود خودکار هم ممنوع است."));
    if (v.actuatorBlockersFa.length) {
      const ul = el(d, "ul", "reasons");
      for (const x of v.actuatorBlockersFa) ul.append(el(d, "li", "", `اجرای دمو: ${x}`));
      cal.append(ul);
    }
    cal.append(el(d, "p", "hint", `حجم خوانده‌شده از صفحه: ${fa(v.volume, 2)}`));
    b.append(cal);

    b.append(el(d, "div", "src", `تغییرات ثبت‌شدهٔ مظنه در این نشست: ${fa(v.samplesRecorded)}`));
    const log = el(d, "div", "log");
    for (const ev of v.events) log.append(el(d, "div", `ev ${ev.level}`, `${ev.time} — ${ev.text}`));
    b.append(el(d, "h4", "", "گزارش رویدادها"), log);
    b.append(el(d, "div", "foot", "سود تضمین‌شده‌ای وجود ندارد. فقط بازار دموی مظنه؛ هیچ قابلیت معاملهٔ واقعی وجود ندارد. اجرای خودکار دمو فقط با اعلام اجازهٔ کتبی پشتیبانی (توسط خود مالک)، فعال‌سازی صریح و برقراری همهٔ شرط‌ها. خطر محدودشدن حساب به‌سبب استفاده از ربات وجود دارد."));
  }
}
