/**
 * Pre-actuation gate (spec §4: ten conditions, ALL required) and §21 entry-halt causes. Pure.
 * Every check fails CLOSED: a missing, unreadable or non-finite input is a failure, and an
 * exception inside evaluation fails every condition.
 *
 * Page truth only: the gate reads the page snapshot. Nothing produced by the extension (panel
 * text, its own state) can satisfy a page condition.
 */
import type { FieldStatus, Freshness } from "../market-data/types";
import type { MachineDoc } from "./doc";
import type { RiskView } from "../risk/book";
import type { Direction } from "../strategy/signal";

export interface PageSnapshot {
  readonly atUtcMs: number;
  readonly hostOk: boolean;
  readonly pathOk: boolean;
  readonly demoVerified: boolean;
  readonly priceStatus: FieldStatus;
  readonly price: number | null;
  readonly msSincePriceSeen: number | null;
  readonly totalBalance: number | null;
  readonly portfolioValue: number | null;
  readonly blockedAmount: number | null;
  readonly margin: number | null;
  readonly pageVolume: number | null;
  readonly displayedSpreadLines: number | null;
  readonly lineValue: number | null;
  readonly ounceFreshness: Freshness;
  /**
   * 1.2.1: «نوع پرتفو» read from the page. Only "UNIT" («یک واحدی») may enter: the meaning of
   * «نیم واحدی» for margin / line value is not confirmed by the owner; UNKNOWN fails closed (G5).
   */
  readonly portfolioType: "UNIT" | "HALF_UNIT" | "UNKNOWN";
  /** 1.2.1: selected tab of the «ثبت سفارش» card. Only "QUICK" («سریع») allows an order action (G7). */
  readonly orderTab: "QUICK" | "ORDER" | "UNKNOWN";
  /** Informational only. The gate and the engine NEVER treat an enabled close button as a position. */
  readonly closeButtonEnabled?: boolean;
}

export interface EntrySignal {
  readonly id: string;
  readonly direction: Direction;
  readonly expectedNetLines: number;
  readonly expiresAtUtcMs: number;
  readonly reason: string;
  /**
   * 1.1: false for every signal of the no-FX model or with prior-only parameters. G9 fails without
   * an explicit true, so such a signal can never reach the click executor.
   */
  readonly autoTradeEligible: boolean;
}

export type GateId = "G1_DOMAIN" | "G2_PATH" | "G3_DEMO_SIGN" | "G4_PRICE" | "G5_ACCOUNT" | "G6_POSITION_KNOWN" | "G7_VOLUME_MATCH" | "G8_OUNCE" | "G9_NET_EDGE" | "G10_RISK";
export const GATE_IDS: readonly GateId[] = ["G1_DOMAIN", "G2_PATH", "G3_DEMO_SIGN", "G4_PRICE", "G5_ACCOUNT", "G6_POSITION_KNOWN", "G7_VOLUME_MATCH", "G8_OUNCE", "G9_NET_EDGE", "G10_RISK"];
export const GATE_FA: Readonly<Record<GateId, string>> = {
  G1_DOMAIN: "۱. دامنهٔ دقیق daryagold.com",
  G2_PATH: "۲. مسیر دقیق /market/demo/mazaneh",
  G3_DEMO_SIGN: "۳. نشانهٔ دمو از DOM سایت",
  G4_PRICE: "۴. قیمت لحظه‌ای معتبر و تازه",
  G5_ACCOUNT: "۵. پرتفو، مسدود و وجه تضمین خوانا و سازگار (نوع پرتفو «یک واحدی»)",
  G6_POSITION_KNOWN: "۶. وضعیت موقعیت قبلی مشخص (بدون موقعیت)",
  G7_VOLUME_MATCH: "۷. تطبیق حجم صفحه با حجم محاسبه‌شده (زبانهٔ «سریع»)",
  G8_OUNCE: "۸. منبع اونس تازه",
  G9_NET_EDGE: "۹. مزیت خالص بیش از حداقل لازم",
  G10_RISK: "۱۰. محدودیت‌های ریسک",
};

export interface GateCheck {
  readonly id: GateId;
  readonly ok: boolean;
  readonly detail: string;
}

export interface GateInputs {
  readonly snap: PageSnapshot | null;
  readonly machine: MachineDoc;
  readonly risk: RiskView | null;
  readonly signal: EntrySignal | null;
  readonly storageError: boolean;
  readonly abnormalMarket: boolean;
  readonly priceSilenceLimitMs: number;
  readonly tomanPerLinePerVolume: number;
  readonly nowUtcMs: number;
}

export interface GateResult {
  readonly ok: boolean;
  readonly checks: readonly GateCheck[];
  readonly failed: readonly GateId[];
}

const fin = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v);

function checks(i: GateInputs): GateCheck[] {
  const s = i.snap;
  const r = i.risk;
  const m = i.machine;
  const out: GateCheck[] = [];
  const add = (id: GateId, ok: boolean, detail: string) => out.push({ id, ok, detail });
  add("G1_DOMAIN", !!s && s.hostOk === true, s ? (s.hostOk ? "OK" : "دامنه نادرست") : "بدون خواندن صفحه");
  add("G2_PATH", !!s && s.pathOk === true, s ? (s.pathOk ? "OK" : "مسیر نادرست") : "بدون خواندن صفحه");
  add("G3_DEMO_SIGN", !!s && s.demoVerified === true, s?.demoVerified ? "OK" : "تأیید نشد");
  const priceOk = !!s && s.priceStatus === "OK" && fin(s.price) && s.price > 0 && fin(s.msSincePriceSeen) && s.msSincePriceSeen >= 0 && s.msSincePriceSeen <= i.priceSilenceLimitMs;
  add("G4_PRICE", priceOk, priceOk ? "OK" : `وضعیت ${s?.priceStatus ?? "?"}، عمر ${s?.msSincePriceSeen ?? "?"} ms`);
  const lineOk = !s || s.lineValue === null || (fin(s.lineValue) && Math.abs(s.lineValue - i.tomanPerLinePerVolume) <= 0.01 * i.tomanPerLinePerVolume);
  const unitOk = !!s && s.portfolioType === "UNIT";
  const accOk =
    !!s && fin(s.portfolioValue) && s.portfolioValue >= 0 && fin(s.blockedAmount) && s.blockedAmount >= 0 && fin(s.margin) && s.margin > 0 && !!r && r.settings.marginIsPerUnitConfirmed === true && lineOk && unitOk;
  add(
    "G5_ACCOUNT",
    accOk,
    accOk ? "OK" : !s || !fin(s.portfolioValue) || !fin(s.blockedAmount) || !fin(s.margin) ? "پرتفو/مسدود/وجه تضمین خوانا نیست" : !r?.settings.marginIsPerUnitConfirmed ? "معنای وجه تضمین تأیید نشده" : !lineOk ? "مقدار هر خط صفحه با مدل هزینه نمی‌خواند" : !unitOk ? `«نوع پرتفو» ${s?.portfolioType === "HALF_UNIT" ? "نیم واحدی است (معنای آن تأیید نشده)" : "نامشخص است"} — فقط «یک واحدی» مجاز` : "نامعتبر",
  );
  const posOk = m.state === "ARMED_DEMO" && m.position === null && m.openCheckLock === null && m.latched.length === 0 && !i.storageError && !!s && s.blockedAmount === 0;
  add("G6_POSITION_KNOWN", posOk, posOk ? "OK" : `وضعیت ${m.state}${m.openCheckLock ? "، قفل بررسی بازشدن" : ""}${m.latched.length ? `، ${m.latched.join("،")}` : ""}${s && s.blockedAmount !== 0 ? `، مسدود ${s.blockedAmount ?? "نامشخص"}` : ""}`);
  const vol = r?.sizing.volume ?? null;
  const quickOk = !!s && s.orderTab === "QUICK";
  const volOk = fin(vol) && vol > 0 && !!s && fin(s.pageVolume) && Math.abs(s.pageVolume - vol) < 1e-9 && quickOk;
  add("G7_VOLUME_MATCH", volOk, volOk ? "OK" : !quickOk && s ? `زبانهٔ «ثبت سفارش» ${s.orderTab === "ORDER" ? "«اوردر»" : "نامشخص"} است — فقط «سریع» مجاز` : `صفحه ${s?.pageVolume ?? "نامشخص"} / محاسبه ${vol ?? "نامشخص"}`);
  add("G8_OUNCE", !!s && s.ounceFreshness === "FRESH", s?.ounceFreshness ?? "UNKNOWN");
  const sig = i.signal;
  const netToman = sig && fin(vol) && fin(sig.expectedNetLines) ? sig.expectedNetLines * i.tomanPerLinePerVolume * vol : null;
  const minNet = r && fin(vol) ? r.profile.minNetEdgeToman * vol : null;
  const edgeOk = !!sig && sig.autoTradeEligible === true && fin(sig.expiresAtUtcMs) && i.nowUtcMs < sig.expiresAtUtcMs && fin(netToman) && fin(minNet) && netToman > 0 && netToman >= minNet;
  add("G9_NET_EDGE", edgeOk, !sig ? "بدون سیگنال" : sig.autoTradeEligible !== true ? "سیگنال مجاز به معاملهٔ خودکار نیست (مدل بدون نرخ ارز یا پارامتر فرض اولیه)" : i.nowUtcMs >= sig.expiresAtUtcMs ? "سیگنال منقضی شده" : `خالص ${netToman ?? "?"} / حداقل ${minNet ?? "?"}`);
  const riskOk = !!r && r.sizing.ok && r.tpsl.entryAllowed && r.daily.length === 0 && !m.emergencyStop && !i.abnormalMarket;
  add("G10_RISK", riskOk, riskOk ? "OK" : [!r ? "ریسک نامشخص" : "", r && !r.sizing.ok ? r.sizing.failures.join("،") : "", r && !r.tpsl.entryAllowed ? `حد سود/ضرر ${r.tpsl.status}` : "", r && r.daily.length ? r.daily.join("،") : "", m.emergencyStop ? "توقف اضطراری" : "", i.abnormalMarket ? "بازار غیرعادی" : ""].filter(Boolean).join(" | "));
  return out;
}

export function evaluateEntryGate(i: GateInputs): GateResult {
  let list: GateCheck[];
  try {
    list = checks(i);
  } catch (e) {
    const msg = `خطای ارزیابی: ${e instanceof Error ? e.message : String(e)}`;
    list = GATE_IDS.map((id) => ({ id, ok: false, detail: msg }));
  }
  if (list.length !== GATE_IDS.length) list = GATE_IDS.map((id) => ({ id, ok: false, detail: "ارزیابی ناقص" }));
  const failed = list.filter((c) => !c.ok).map((c) => c.id);
  return { ok: failed.length === 0, checks: list, failed };
}

// ───────────────────────────── §21 halt causes ─────────────────────────────

export type HaltCause =
  | "PRICE_INVALID"
  | "OUNCE_STALE"
  | "DOM_UNAVAILABLE"
  | "PAGE_CHANGED"
  | "ACCOUNT_UNAVAILABLE"
  | "VOLUME_MISMATCH"
  | "POSITION_UNKNOWN"
  | "ENTRY_NOT_CONFIRMED"
  | "EXIT_NOT_CONFIRMED"
  | "STORAGE_ERROR"
  | "FINANCIAL_MISMATCH"
  | "ABNORMAL_MARKET"
  | "EMERGENCY_STOP";

export const HALT_CAUSE_FA: Readonly<Record<HaltCause, string>> = {
  PRICE_INVALID: "قیمت نامعتبر یا قطع قیمت",
  OUNCE_STALE: "منبع اونس کهنه یا نامشخص",
  DOM_UNAVAILABLE: "عدم دسترسی به DOM (عنصر قیمت پیدا نشد/مبهم)",
  PAGE_CHANGED: "تغییر صفحه یا نشانهٔ دمو",
  ACCOUNT_UNAVAILABLE: "عدم دسترسی به اطلاعات حساب",
  VOLUME_MISMATCH: "عدم تطبیق حجم صفحه با حجم مجاز",
  POSITION_UNKNOWN: "نامشخص بودن موقعیت",
  ENTRY_NOT_CONFIRMED: "تأیید نشدن ورود",
  EXIT_NOT_CONFIRMED: "تأیید نشدن خروج",
  STORAGE_ERROR: "خطای ذخیره‌سازی",
  FINANCIAL_MISMATCH: "عدم تطبیق داده‌های مالی",
  ABNORMAL_MARKET: "شرایط غیرعادی بازار",
  EMERGENCY_STOP: "توقف اضطراری",
};

/** Every §21 cause that currently forbids a new entry. Latched causes come from the machine document. */
export function entryHaltCauses(i: { snap: PageSnapshot | null; machine: MachineDoc; storageError: boolean; abnormalMarket: boolean; allowedVolume: number | null; priceSilenceLimitMs: number }): HaltCause[] {
  const r = new Set<HaltCause>();
  const s = i.snap;
  if (i.machine.emergencyStop) r.add("EMERGENCY_STOP");
  if (!s) {
    r.add("DOM_UNAVAILABLE");
  } else {
    if (!s.hostOk || !s.pathOk || !s.demoVerified) r.add("PAGE_CHANGED");
    if (s.priceStatus === "MISSING" || s.priceStatus === "AMBIGUOUS" || s.priceStatus === "INSIDE_EXTENSION" || s.priceStatus === "NOT_CALIBRATED") r.add("DOM_UNAVAILABLE");
    else if (s.priceStatus !== "OK" || !fin(s.price) || s.msSincePriceSeen === null || s.msSincePriceSeen > i.priceSilenceLimitMs) r.add("PRICE_INVALID");
    if (s.ounceFreshness !== "FRESH") r.add("OUNCE_STALE");
    if (!fin(s.portfolioValue) || !fin(s.blockedAmount) || !fin(s.margin)) r.add("ACCOUNT_UNAVAILABLE");
    if (i.allowedVolume !== null && (!fin(s.pageVolume) || Math.abs(s.pageVolume - i.allowedVolume) > 1e-9)) r.add("VOLUME_MISMATCH");
  }
  if (i.machine.state === "UNKNOWN" || i.machine.state === "RECOVERY_REQUIRED") r.add("POSITION_UNKNOWN");
  for (const c of i.machine.latched) r.add(c);
  if (i.machine.openCheckLock) r.add("ENTRY_NOT_CONFIRMED");
  if (i.storageError) r.add("STORAGE_ERROR");
  if (i.abnormalMarket) r.add("ABNORMAL_MARKET");
  return [...r];
}

/** Heuristic abnormal-market detector (documented, configurable): a price jump or a displayed spread far outside normal. */
export interface AbnormalConfig {
  readonly maxJumpLines: number;
  readonly jumpWindowMs: number;
  readonly maxSpreadLines: number;
  readonly holdMs: number;
}
export const DEFAULT_ABNORMAL: AbnormalConfig = { maxJumpLines: 150, jumpWindowMs: 10_000, maxSpreadLines: 30, holdMs: 60_000 };

export class AbnormalMarketDetector {
  private last: { t: number; p: number } | null = null;
  private until = Number.NEGATIVE_INFINITY;
  reason: string | null = null;
  constructor(private readonly cfg: AbnormalConfig = DEFAULT_ABNORMAL) {}
  observe(s: PageSnapshot | null): boolean {
    if (s && s.priceStatus === "OK" && fin(s.price)) {
      if (this.last && s.atUtcMs - this.last.t <= this.cfg.jumpWindowMs && Math.abs(s.price - this.last.p) > this.cfg.maxJumpLines) {
        this.until = s.atUtcMs + this.cfg.holdMs;
        this.reason = `پرش قیمت ${Math.abs(s.price - this.last.p)} خط`;
      }
      this.last = { t: s.atUtcMs, p: s.price };
    }
    if (s && fin(s.displayedSpreadLines) && s.displayedSpreadLines > this.cfg.maxSpreadLines) {
      this.until = s.atUtcMs + this.cfg.holdMs;
      this.reason = `اسپرد نمایش‌داده‌شده ${s.displayedSpreadLines} خط`;
    }
    return s !== null && s.atUtcMs < this.until;
  }
}
