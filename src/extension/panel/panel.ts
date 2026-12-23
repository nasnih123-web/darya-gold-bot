/**
 * Persian RTL panel (read-only phase). Rendered inside a CLOSED shadow root attached to a host
 * element marked as extension-owned, so:
 *  - panel text can never be read as a site demo sign or a site price,
 *  - site CSS does not leak in.
 * Unreadable values are shown as «نامشخص», never as a fabricated zero (spec §15).
 * Contains NO trade controls in this phase.
 */
import { EXT_HOST_ID, EXT_OWNED_ATTR, READ_FIELD_FA, READ_FIELDS, type ReadField } from "../content/page-reader";
import { PANEL_CSS } from "./panel-css";
import { CONTROL_FIELD_FA, CONTROL_FIELDS, type ControlField } from "../content/controls";

export interface PanelView {
  readonly botStateFa: string;
  readonly halted: boolean;
  readonly haltReasonsFa: readonly string[];
  readonly demo: { readonly verified: boolean; readonly evidence: string | null };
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
  readonly pickingFor: ReadField | ControlField | null;
  readonly samplesRecorded: number;
  readonly events: readonly { readonly time: string; readonly level: "info" | "warn" | "error"; readonly text: string }[];
}

export interface PanelActions {
  onStart(): void;
  onStop(): void;
  onEmergency(): void;
  onPick(field: ReadField | ControlField): void;
  onSuggest(): void;
}

const fa = (n: number | null, digits = 0): string =>
  n === null || !Number.isFinite(n) ? "نامشخص" : n.toLocaleString("fa-IR", { maximumFractionDigits: digits, minimumFractionDigits: 0 });

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export class Panel {
  private host: HTMLElement | null = null;
  private root: ShadowRoot | null = null;
  private body: HTMLElement | null = null;
  private lastView: PanelView | null = null;

  constructor(
    private readonly doc: Document,
    private readonly actions: PanelActions,
  ) {}

  /** Idempotent: removes stray duplicates and (re)attaches exactly one host. */
  mount(): void {
    const existing = Array.from(this.doc.querySelectorAll(`#${EXT_HOST_ID}`));
    for (const e of existing) if (e !== this.host) e.remove();
    if (this.host && this.host.isConnected) return;
    if (!this.host) {
      const host = this.doc.createElement("div");
      host.id = EXT_HOST_ID;
      host.setAttribute(EXT_OWNED_ATTR, "panel");
      const root = host.attachShadow({ mode: "closed" });
      const style = this.doc.createElement("style");
      style.textContent = PANEL_CSS;
      root.appendChild(style);
      const body = el(this.doc, "div", "p");
      body.dir = "rtl";
      body.lang = "fa";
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

  get isMounted(): boolean {
    return !!this.host && this.host.isConnected;
  }

  /** For tests only: the closed shadow root is otherwise unreachable from the page. */
  get shadowForTests(): ShadowRoot | null {
    return this.root;
  }

  render(v: PanelView): void {
    this.lastView = v;
    const d = this.doc;
    const b = this.body;
    if (!b) return;
    b.replaceChildren();

    const head = el(d, "div", "head");
    head.append(el(d, "b", "title", "ربات تأخیر مظنه — دریاگلد"), el(d, "span", "badge", "فقط‌خواندنی · دمو"));
    b.append(head);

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
    card("تأخیر برآوردی", "نامشخص", "مدل تأخیر در فاز ۳ ساخته می‌شود", "off");
    card("نشانهٔ دمو", v.demo.verified ? "تأیید شد" : "تأیید نشد", v.demo.evidence ? `شاهد: «${v.demo.evidence}»` : "از DOM سایت", v.demo.verified ? "" : "warn");
    b.append(grid);
    b.append(el(d, "div", "src", `منبع اونس: ${v.ounce.source} — به‌روزرسانی حدود ۳۰ ثانیه‌ای؛ برای تأخیرهای چندثانیه‌ای ممکن است کافی نباشد.${v.ounce.error ? ` خطا: ${v.ounce.error}` : ""}`));

    const acc = el(d, "div", "grid");
    const accLabels: Record<keyof PanelView["account"], string> = {
      totalBalance: "موجودی کل",
      portfolioValue: "ارزش پرتفو",
      blockedAmount: "مبلغ مسدود",
      margin: "وجه تضمین",
    };
    for (const k of Object.keys(accLabels) as (keyof PanelView["account"])[]) {
      const c = el(d, "div", "card small");
      c.append(el(d, "small", "", accLabels[k]), el(d, "div", "mid", fa(v.account[k])));
      acc.append(c);
    }
    b.append(el(d, "h4", "", "وضعیت حساب (فقط خواندن)"), acc);

    const actions = el(d, "div", "actions");
    const btn = (text: string, cls: string, fn: () => void) => {
      const x = el(d, "button", cls, text);
      x.type = "button";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        fn();
      });
      actions.append(x);
    };
    btn("شروع پایش", "go", () => this.actions.onStart());
    btn("توقف", "", () => this.actions.onStop());
    btn("توقف اضطراری", "danger", () => this.actions.onEmergency());
    b.append(actions);

    const cal = el(d, "details", "cal");
    cal.append(el(d, "summary", "", "کالیبراسیون عناصر خواندنی"));
    const pickLabel = v.pickingFor === null ? null : (CONTROL_FIELDS as readonly string[]).includes(v.pickingFor) ? CONTROL_FIELD_FA[v.pickingFor as ControlField] : READ_FIELD_FA[v.pickingFor as ReadField];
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
    cal.append(el(d, "p", "hint", "عناصر کنترلی — در این نسخه فقط ذخیره و پس از هر تغییر صفحه دوباره اعتبارسنجی می‌شوند؛ هیچ‌گاه کلیک نمی‌شوند:"));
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
    cal.append(el(d, "p", "hint", `حجم خوانده‌شده از صفحه: ${fa(v.volume, 2)}`));
    b.append(cal);

    b.append(el(d, "div", "src", `تغییرات ثبت‌شدهٔ مظنه در این نشست: ${fa(v.samplesRecorded)}`));
    const log = el(d, "div", "log");
    for (const ev of v.events) log.append(el(d, "div", `ev ${ev.level}`, `${ev.time} — ${ev.text}`));
    b.append(el(d, "h4", "", "گزارش رویدادها"), log);
    b.append(el(d, "div", "foot", "سود تضمین‌شده‌ای وجود ندارد. این نسخه هیچ کلیک معاملاتی انجام نمی‌دهد."));
  }
}
