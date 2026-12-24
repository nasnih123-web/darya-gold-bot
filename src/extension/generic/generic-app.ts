/**
 * Generic-site observer (1.2): runs on an https site the OWNER added in the popup (optional host
 * permission granted per origin at runtime). OBSERVATION + DRY RUN ONLY.
 *
 *  - The owner calibrates by point-and-click: the price element (required) and a spread element
 *    (optional). Selectors are saved per origin in chrome.storage.local (`dg.siteCal.v1:<origin>`).
 *  - Price changes are observed (MutationObserver, ≥ 250 ms throttle, change-only) and sent to the
 *    service worker, which stores them (IndexedDB `siteSamples`) and measures the lag vs the world ounce.
 *  - While picking, every pointer/mouse/touch event is swallowed at the window capture phase so the
 *    picked element can never trigger the site.
 *  - This module (and the generic-content bundle) contains no click, no input writing, no dispatchEvent:
 *    a generic site has NO click capability (see src/sites/site-adapter.ts, clickPolicy).
 */
import { PriceWatcher } from "../content/price-watcher";
import { EXT_OWNED_ATTR, EXT_VERSION_ATTR, hostIdFor, isExtensionOwned, readField, selectorFor } from "../content/page-reader";
import { EXT_VERSION } from "../version";
import { GENERIC_READ_FIELDS, isGenericCalibration, type GenericCalibration, type GenericField, type GenericSiteConfig } from "../../sites/generic-adapter";
import { SITES_KEYS } from "../../sites/registry";
import type { TypedStore } from "../../storage/kv";
import type { Request, Response, SiteAnalysis } from "../messages";
import type { FeedsPublicStatus } from "../background/feeds";

export interface GenericAppDeps {
  readonly doc: Document;
  readonly win: Window;
  readonly kv: TypedStore;
  readonly send: (req: Request) => Promise<Response>;
  readonly refreshMs?: number;
}

const PICK_EVENTS = ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "click", "dblclick", "auxclick"] as const;
const fa = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "نامشخص" : x.toLocaleString("fa-IR", { maximumFractionDigits: d }));
const sec = (ms: number | null | undefined, d = 1) => (ms === null || ms === undefined ? "نامشخص" : `${fa(ms / 1000, d)} ث`);

export class GenericApp {
  site: GenericSiteConfig | null = null;
  cal: GenericCalibration = {};
  picking: GenericField | null = null;
  analysis: SiteAnalysis | null = null;
  feeds: FeedsPublicStatus | null = null;
  lastPrice: number | null = null;
  sent = 0;
  private root: ShadowRoot | null = null;
  private host: HTMLElement | null = null;
  readonly watcher: PriceWatcher;
  private timer: ReturnType<typeof setInterval> | null = null;

  private readonly onPick = (e: Event) => {
    if (!this.picking) return;
    const t = e.target && (e.target as Node).nodeType === 1 ? (e.target as Element) : null;
    if (t && isExtensionOwned(t)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === "click" && t) void this.pick(t);
  };

  constructor(private readonly d: GenericAppDeps) {
    this.watcher = new PriceWatcher(d.doc, () => this.cal.price, {
      onRead: () => undefined,
      onSample: (s) => {
        this.lastPrice = s.price;
        this.sent++;
        void this.d.send({ type: "SITE_RECORD", sample: { tsUtcMs: s.tsUtcMs, price: s.price, selector: s.selector, seq: s.seq } }).catch(() => undefined);
      },
    });
  }

  async init(): Promise<boolean> {
    const r = await this.d.send({ type: "SITE_CONFIG" }).catch(() => null);
    if (!r || !r.ok || !("site" in r)) return false; // not an owner-added site: do nothing at all
    this.site = r.site;
    this.cal = (await this.d.kv.read(SITES_KEYS.calibration(r.site.origin), isGenericCalibration)) ?? {};
    for (const ev of PICK_EVENTS) this.d.win.addEventListener(ev, this.onPick, true);
    this.mount();
    this.watcher.start();
    this.timer = setInterval(() => void this.refresh(), this.d.refreshMs ?? 2000);
    await this.refresh();
    return true;
  }

  stop(): void {
    this.watcher.stop();
    if (this.timer) clearInterval(this.timer);
    for (const ev of PICK_EVENTS) this.d.win.removeEventListener(ev, this.onPick, true);
    this.host?.remove();
  }

  spread(): number | null {
    const r = readField(this.d.doc, this.cal.spread);
    return r.status === "OK" ? r.value : null;
  }

  async refresh(): Promise<void> {
    const [a, f] = await Promise.all([this.d.send({ type: "SITE_ANALYSIS", spread: this.spread() }).catch(() => null), this.d.send({ type: "GET_FEEDS" }).catch(() => null)]);
    if (a && a.ok && "siteAnalysis" in a) this.analysis = a.siteAnalysis;
    if (f && f.ok && "feeds" in f) this.feeds = f.feeds;
    this.render();
  }

  async pick(el: Element): Promise<void> {
    const field = this.picking;
    if (!field || !this.site) return;
    const selector = selectorFor(el);
    const read = readField(this.d.doc, selector);
    this.picking = null;
    if (read.status !== "OK") {
      this.render(`عنصر انتخاب‌شده عدد معتبر نیست یا یکتا نیست (${read.status}).`);
      return;
    }
    this.cal = { ...this.cal, [field]: selector, calibratedAtUtcMs: Date.now() };
    await this.d.kv.write(SITES_KEYS.calibration(this.site.origin), this.cal);
    this.watcher.dedupe.reset();
    this.watcher.readNow();
    this.render(`${field === "price" ? "قیمت" : "اسپرد"} کالیبره شد: ${fa(read.value)}`);
  }

  private mount(): void {
    const doc = this.d.doc;
    // 1.3.1: per-build id; only this build's own stale host is ever removed (never another build's panel).
    const id = hostIdFor(`generic-${EXT_VERSION}`);
    for (const old of Array.from(doc.querySelectorAll(`[id="${id}"]`))) old.remove();
    const host = doc.createElement("div");
    host.id = id;
    host.setAttribute(EXT_OWNED_ATTR, "generic-panel");
    host.setAttribute(EXT_VERSION_ATTR, EXT_VERSION);
    host.style.cssText = "position:fixed;bottom:12px;left:12px;z-index:2147483647;";
    this.root = host.attachShadow({ mode: "closed" });
    this.host = host;
    doc.body.appendChild(host);
  }

  private el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] {
    const e = this.d.doc.createElement(tag);
    if (text !== undefined) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  }

  /** Text of the panel (tests). */
  text(): string {
    return this.root?.textContent ?? "";
  }

  /** Buttons of the panel by text prefix (tests and E2E). */
  button(prefix: string): HTMLButtonElement | null {
    return (Array.from(this.root?.querySelectorAll("button") ?? []).find((b) => (b.textContent ?? "").startsWith(prefix)) as HTMLButtonElement | undefined) ?? null;
  }

  render(note?: string): void {
    const root = this.root;
    if (!root || !this.site) return;
    const box = this.el("div", undefined, "box");
    const style = this.el("style", ".box{font:12px/1.8 Tahoma,Arial,sans-serif;direction:rtl;width:330px;max-height:70vh;overflow:auto;background:#0f131c;color:#e9edf4;border:1px solid #2bb3a3;border-radius:10px;padding:8px}b{color:#f3d36b}.big{font-size:18px;color:#f3d36b}.warn{color:#ffb3b8}small{color:#9aa6b8;display:block}button{background:#17524d;color:#e9fffd;border:1px solid #2bb3a3;border-radius:6px;padding:2px 6px;margin:2px;font:inherit;cursor:pointer}ul{margin:2px 0;padding-inline-start:16px}a{color:#2bb3a3}");
    box.append(this.el("b", `ربات تأخیر — ${this.site.labelFa}`), this.el("small", "فقط مشاهده و اجرای خشک · کلیک روی این سایت غیرفعال است (آداپتور عمومی)"));
    const f = this.feeds?.xau;
    const e = f?.latest ?? null;
    box.append(this.el("div", `اونس جهانی: ${fa(e?.price)} دلار`, "big"));
    box.append(this.el("small", f ? `${f.liveLabel ? "زنده" : "غیرزنده — " + (f.blocksFa.join("، ") || "نامشخص")} · منبع ${f.selected ?? "—"} · عمر ${sec(f.ageMs)}` : "وضعیت منبع اونس نامشخص", f?.liveLabel ? "" : "warn"));
    const pr = readField(this.d.doc, this.cal.price);
    box.append(this.el("div", `قیمت این سایت: ${this.cal.price ? fa(pr.value) : "کالیبره نشده"}${pr.status !== "OK" && this.cal.price ? ` (${pr.status})` : ""}`));
    const sp = this.spread();
    if (this.cal.spread) box.append(this.el("small", `اسپرد: ${fa(sp)}`));
    const a = this.analysis;
    if (a) {
      const D = a.delays;
      const ci = (c: readonly [number, number] | null) => (c ? ` (۹۰٪: ${sec(c[0])}–${sec(c[1])})` : " (بازه: دادهٔ ناکافی)");
      const ul = this.el("ul");
      for (const line of [
        `تأخیر واکنش (نیم‌واکنش): ${sec(D.observedReactionDelay.halfReactionMs)}${ci(D.observedReactionDelay.halfReactionCiMs)} · وضعیت ${a.lag.confidence} · ${fa(a.lag.validEvents, 0)} رویداد`,
        `اولین واکنش هم‌جهت: ${sec(D.observedReactionDelay.firstReaction.medianMs)}${ci(D.observedReactionDelay.firstReaction.ciMs)} · ${fa(D.observedReactionDelay.firstReaction.n, 0)} رویداد`,
        `تأخیر منبع اونس: ${sec(D.feedDelay.medianMs, 2)} · قابل‌استفاده پس از دریافت: ${sec(D.actionableDelay.estimateMs)}${ci(D.actionableDelay.ciMs)}`,
        `کف وضوح: ${sec(D.combinedFloorMs, 2)} (اونس ${sec(D.xauResolutionFloorMs, 2)}، مشاهدهٔ صفحه ${sec(D.siteObservationFloorMs, 2)})`,
        `β (واحد قیمت سایت به ازای ۱ دلار اونس): ${fa(a.lag.betaUnitsPerUsd, 3)} · ردیف‌ها: سایت ${fa(a.siteRows, 0)}، اونس ${fa(a.ounceRows, 0)}`,
        a.decision.direction ? `سیگنال آزمایشی (اجرای خشک): ${a.decision.direction === "BUY" ? "خرید" : "فروش"} · خالص مورد انتظار ${fa(a.decision.expectedNetUnits)}` : `بدون سیگنال: ${a.decision.rejectionsFa.slice(0, 2).join(" ")}`,
        `معاملات کاغذی: ${fa(a.paper.expectancy.n, 0)} بسته‌شده · میانگین واقعی ${fa(a.paper.expectancy.meanRealised)} در برابر پیش‌بینی ${fa(a.paper.expectancy.meanPredicted)} · ${a.paper.expectancy.reasonFa}`,
        D.exactnessFa,
      ]) ul.append(this.el("li", line));
      box.append(ul);
    }
    const actions = this.el("div");
    for (const g of GENERIC_READ_FIELDS) {
      const btn = this.el("button", this.picking === g.id ? `در حال انتخاب ${g.labelFa}… (Esc لغو)` : `انتخاب ${g.labelFa}`);
      btn.type = "button";
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.picking = this.picking === g.id ? null : g.id;
        this.render(this.picking ? "روی عدد مورد نظر در صفحه کلیک کنید؛ کلیک به سایت نمی‌رسد." : undefined);
      });
      actions.append(btn);
    }
    box.append(actions);
    if (note) box.append(this.el("small", note));
    root.replaceChildren(style, box);
  }
}
