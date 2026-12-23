/**
 * Calibration of TRADE CONTROLS (spec §16): buy button, sell button, volume input and the close
 * button inside an open-trade row.
 *
 * In Phases 2–4 these are STORED AND VALIDATED ONLY. Nothing in this module (or anywhere in the
 * shipped source — see safety.test.ts) clicks, focuses, types into or submits them. The validator
 * deliberately returns a status, never the Element, so no caller can act on a resolved control.
 *
 * Re-validation (after reload or any DOM change): the stored selector must match exactly one
 * site-owned element whose tag and normalised text still equal the fingerprint captured when the
 * user picked it. Otherwise the control is CHANGED/MISSING/AMBIGUOUS and must not be used.
 *
 * Close-trade safety (spec §14): a picked close button whose text or row mentions the portfolio
 * («پرتفو») is rejected; a close button must live inside a row-like container. The calibrated
 * close button is only a TEMPLATE — a later phase must re-identify it inside the specific open
 * row at that moment; the stored selector alone is never authoritative.
 */
import { elementText, isExtensionOwned, selectorFor } from "./page-reader";
import { denyReason } from "./hints";

export const CONTROL_FIELDS = ["buyButton", "sellButton", "volumeInput", "tpInput", "slInput"] as const;
/** Pre-1.0 key: the old close-button fingerprint is NOT trusted under the 1.0 open-trades rules and is dropped on load (see open-trades.ts). */
export const LEGACY_CONTROL_KEYS = ["tradeCloseButton"] as const;
export type ControlField = (typeof CONTROL_FIELDS)[number];

export const CONTROL_FIELD_FA: Readonly<Record<ControlField, string>> = {
  buyButton: "دکمهٔ خرید (فقط ذخیره)",
  sellButton: "دکمهٔ فروش (فقط ذخیره)",
  volumeInput: "ورودی حجم",
  tpInput: "ورودی «حد سود» سایت (اختیاری)",
  slInput: "ورودی «حد ضرر» سایت (اختیاری)",
};

export interface ControlFingerprint {
  readonly selector: string;
  readonly tag: string;
  /** Normalised own text (buttons) or empty for inputs; max 40 chars. */
  readonly text: string;
  /** Pre-1.0 close-button field; always null since 1.0 (the trade-row close button has its own calibration in open-trades.ts). */
  readonly rowSelector: string | null;
  readonly pickedAtUtcMs: number;
}
export type ControlCalibration = Partial<Record<ControlField, ControlFingerprint>>;

export type ControlStatus =
  | "OK"
  | "NOT_CALIBRATED"
  | "MISSING"
  | "AMBIGUOUS"
  | "INSIDE_EXTENSION"
  | "CHANGED" // tag or text differ from the fingerprint: DOM changed, do not use
  | "WRONG_KIND" // e.g. volume field is not an input, buy/sell is not a button-like element
  | "PORTFOLIO_CLOSE" // looks like the portfolio-close control: never acceptable
  | "NO_ROW"; // close button not inside a row-like container

export const CONTROL_STATUS_FA: Readonly<Record<ControlStatus, string>> = {
  OK: "معتبر",
  NOT_CALIBRATED: "کالیبره نشده",
  MISSING: "پیدا نشد",
  AMBIGUOUS: "مبهم (بیش از یک عنصر)",
  INSIDE_EXTENSION: "متعلق به افزونه",
  CHANGED: "ساختار صفحه تغییر کرده — استفاده ممنوع",
  WRONG_KIND: "نوع عنصر نادرست",
  PORTFOLIO_CLOSE: "کنترل پرتفو/لغو سفارش (فهرست ممنوع) — رد شد",
  NO_ROW: "داخل ردیف معامله نیست",
};

const PORTFOLIO_RE = /پرتفو|پرتفوی|portfolio/i;

export const normText = (s: string): string => s.replace(/[\s\u200c\u200f\u200e]+/g, " ").trim().slice(0, 40);

function isButtonLike(el: Element): boolean {
  const tag = el.tagName;
  if (tag === "BUTTON" || tag === "A") return true;
  if (tag === "INPUT") return ["button", "submit"].includes((el as HTMLInputElement).type);
  return el.getAttribute("role") === "button" || el.hasAttribute("onclick") || el.tagName === "DIV" || el.tagName === "SPAN";
}

function kindOk(field: ControlField, el: Element): boolean {
  if (field === "volumeInput" || field === "tpInput" || field === "slInput") return el.tagName === "INPUT" && !["button", "submit", "checkbox", "radio", "hidden"].includes((el as HTMLInputElement).type);
  return isButtonLike(el);
}

function textOf(field: ControlField, el: Element): string {
  return field === "volumeInput" || field === "tpInput" || field === "slInput" ? "" : normText(el.textContent ?? "");
}

/** Builds a fingerprint from a user-picked element, or a rejection status. */
export function fingerprintControl(field: ControlField, el: Element, nowUtcMs: number): { ok: true; fp: ControlFingerprint } | { ok: false; status: ControlStatus } {
  if (isExtensionOwned(el)) return { ok: false, status: "INSIDE_EXTENSION" };
  if (denyReason(el) !== null) return { ok: false, status: "PORTFOLIO_CLOSE" };
  if (!kindOk(field, el)) return { ok: false, status: "WRONG_KIND" };
  if (PORTFOLIO_RE.test(el.textContent ?? "")) return { ok: false, status: "PORTFOLIO_CLOSE" };
  return { ok: true, fp: { selector: selectorFor(el), tag: el.tagName, text: textOf(field, el), rowSelector: null, pickedAtUtcMs: nowUtcMs } };
}

/** Re-validates a stored control. Returns a status only — never the element. */
export function validateControl(doc: Document, field: ControlField, fp: ControlFingerprint | undefined): ControlStatus {
  if (!fp) return "NOT_CALIBRATED";
  let all: Element[];
  try {
    all = Array.from(doc.querySelectorAll(fp.selector));
  } catch {
    return "MISSING";
  }
  const site = all.filter((e) => !isExtensionOwned(e));
  if (all.length > 0 && site.length === 0) return "INSIDE_EXTENSION";
  if (site.length === 0) return "MISSING";
  if (site.length > 1) return "AMBIGUOUS";
  const el = site[0] as Element;
  if (denyReason(el) !== null) return "PORTFOLIO_CLOSE"; // denylist wins over any stored fingerprint
  if (!kindOk(field, el)) return "WRONG_KIND";
  if (el.tagName !== fp.tag || textOf(field, el) !== fp.text) return "CHANGED";
  if (PORTFOLIO_RE.test(el.textContent ?? "")) return "PORTFOLIO_CLOSE";
  // A twin (same tag + same text) elsewhere on the page makes the choice uncertain.
  if (fp.text) {
    const twins = Array.from(doc.getElementsByTagName(fp.tag)).filter((e) => !isExtensionOwned(e) && normText(e.textContent ?? "") === fp.text);
    if (twins.length > 1) return "AMBIGUOUS";
  }
  return "OK";
}

/** Drops pre-1.0 keys that are no longer trusted. */
export function stripLegacyControls(c: ControlCalibration): { controls: ControlCalibration; dropped: string[] } {
  const out: Record<string, ControlFingerprint> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(c)) {
    if ((CONTROL_FIELDS as readonly string[]).includes(k)) out[k] = v as ControlFingerprint;
    else dropped.push(k);
  }
  return { controls: out as ControlCalibration, dropped };
}

/** Reads (never writes) the numeric value of a calibrated input (volume by default). */
export function readVolume(doc: Document, fp: ControlFingerprint | undefined, field: "volumeInput" | "tpInput" | "slInput" = "volumeInput"): number | null {
  if (validateControl(doc, field, fp) !== "OK" || !fp) return null;
  const el = doc.querySelector(fp.selector);
  if (!el) return null;
  const n = Number(elementText(el).replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0)).replace(/[٫]/g, ".").trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function isControlCalibration(x: unknown): x is ControlCalibration {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  for (const [k, v] of Object.entries(x)) {
    if ((LEGACY_CONTROL_KEYS as readonly string[]).includes(k)) continue;
    if (!(CONTROL_FIELDS as readonly string[]).includes(k)) return false;
    if (typeof v !== "object" || v === null) return false;
    const f = v as Record<string, unknown>;
    if (typeof f["selector"] !== "string" || typeof f["tag"] !== "string" || typeof f["text"] !== "string" || typeof f["pickedAtUtcMs"] !== "number") return false;
    if (f["rowSelector"] !== null && typeof f["rowSelector"] !== "string") return false;
  }
  return true;
}
