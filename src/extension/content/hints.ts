/**
 * Text-anchored calibration HINTS derived from the owner's screenshots of the logged-in demo
 * page (2026-12-23, see docs/reports/REAL_PAGE_NOTES.md). These are LABELS used to propose
 * candidates; they are never data. Every candidate is validated (unique, site-owned, parses
 * as a number / right kind) and the user must press «پیشنهاد خودکار» to accept them; the
 * normal per-read validation then applies on every tick.
 *
 * Also defines the DENYLIST of controls that must never be accepted as any trade control,
 * most importantly the «بستن» button inside the «پرتفوی شما» card (close PORTFOLIO).
 */
import { parseDisplayedNumber } from "../../core/market-data/parse";
import { isExtensionOwned, selectorFor, type ReadField } from "./page-reader";

/** Normalises whitespace; ZWNJ/bidi marks are removed (so «لحظه‌ای» and «لحظهای» compare equal). */
export const norm = (s: string | null | undefined): string => (s ?? "").replace(/[\u200c\u200f\u200e]/g, "").replace(/[\s\u00a0]+/g, " ").trim();

export function ownText(el: Element): string {
  let s = "";
  for (const n of Array.from(el.childNodes)) if (n.nodeType === 3) s += n.textContent ?? "";
  return norm(s);
}

/** Label anchors observed on the real page (labels only). */
export const READ_HINTS: Readonly<Partial<Record<ReadField, { readonly label: RegExp; readonly scope?: RegExp }>>> = {
  mazanehPrice: { label: /^قیمت لحظه ?ای بازار$/, scope: /^ثبت سفارش$/ },
  spread: { label: /^اسپرد\s*[:：]?/, scope: /^ثبت سفارش$/ },
  totalBalance: { label: /^موجودی کل$/, scope: /^پرتفوی شما$/ },
  portfolioValue: { label: /^ارزش پرتفو$/, scope: /^پرتفوی شما$/ },
  blockedAmount: { label: /^پرتفوی مسدود$/, scope: /^پرتفوی شما$/ },
  margin: { label: /^وجه تضمین$/, scope: /^پرتفوی شما$/ },
  lineValue: { label: /^مقدار هر خط$/, scope: /^پرتفوی شما$/ },
};

/** Page-specific demo heading/title (a bare «دمو» — nav menu, extension panels — is NOT enough). */
export const DEMO_PAGE_HEADING = /^دموی?\s+معاملات\s+مظنه(\s+طلا)?$/;

const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TITLE", "META", "HEAD"]);

function siteElements(doc: Document): Element[] {
  const out: Element[] = [];
  const root = doc.body;
  if (!root) return out;
  const w = doc.createTreeWalker(root, 1);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const el = n as Element;
    if (SKIP.has(el.tagName) || isExtensionOwned(el)) continue;
    out.push(el);
  }
  return out;
}

/** Smallest ancestor of a scope title that also contains `el`. */
function inScope(doc: Document, el: Element, scope: RegExp | undefined): boolean {
  if (!scope) return true;
  const titles = siteElements(doc).filter((e) => scope.test(ownText(e)));
  return titles.some((t) => {
    let a: Element | null = t.parentElement;
    for (let i = 0; a && i < 8; i++, a = a.parentElement) if (a.contains(el)) return true;
    return false;
  });
}

/** True when `el` sits inside the «ثبت سفارش» (order entry) card. */
export function inOrderCard(doc: Document, el: Element): boolean {
  return inScope(doc, el, /^ثبت سفارش$/);
}

const isLeaf = (e: Element) => e.children.length === 0;
/** A value element: one number, optionally with a currency word; no other text (so «اسپرد: ۳» is not the price). */
export const isPureNumber = (text: string | null): boolean =>
  parseDisplayedNumber(text).ok && norm(text).replace(/[0-9۰-۹٠-٩,٬٫.\s]|تومان|ریال/g, "") === "";

export type HintOutcome = { readonly ok: true; readonly selector: string } | { readonly ok: false; readonly reason: "LABEL_NOT_FOUND" | "LABEL_AMBIGUOUS" | "VALUE_NOT_FOUND" | "VALUE_AMBIGUOUS" };

/** Finds the numeric value element next to a label (same element if it holds the number, e.g. «اسپرد: ۳»). */
export function findReadCandidate(doc: Document, field: ReadField): HintOutcome {
  const hint = READ_HINTS[field];
  if (!hint) return { ok: false, reason: "LABEL_NOT_FOUND" };
  const labels = siteElements(doc).filter((e) => hint.label.test(ownText(e)) && inScope(doc, e, hint.scope));
  if (labels.length === 0) return { ok: false, reason: "LABEL_NOT_FOUND" };
  if (labels.length > 1) return { ok: false, reason: "LABEL_AMBIGUOUS" };
  const label = labels[0] as Element;
  if (parseDisplayedNumber(ownText(label).replace(hint.label, "")).ok && isLeaf(label)) return { ok: true, selector: selectorFor(label) };
  let a: Element | null = label.parentElement;
  for (let i = 0; a && i < 4; i++, a = a.parentElement) {
    const nums = Array.from(a.querySelectorAll("*")).filter((e) => e !== label && isLeaf(e) && !isExtensionOwned(e) && isPureNumber(e.textContent));
    if (nums.length === 1) return { ok: true, selector: selectorFor(nums[0] as Element) };
    if (nums.length > 1) return { ok: false, reason: "VALUE_AMBIGUOUS" };
  }
  return { ok: false, reason: "VALUE_NOT_FOUND" };
}

const isButton = (e: Element) => e.tagName === "BUTTON" || e.getAttribute("role") === "button" || (e.tagName === "INPUT" && ["button", "submit"].includes((e as HTMLInputElement).type));

/** Why an element must never be used as a trade control, or null. */
export function denyReason(el: Element): string | null {
  const t = norm(el.textContent);
  const named = norm(`${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`);
  // 1.2.1 (observed 2026-12-24): news-panel close, portfolio-type toggle and the order-card «اوردر» tab are never controls.
  if (/بستن\s*اخبار/.test(`${t} ${named}`)) return "NEWS_CLOSE";
  if (/^(یک|نیم) واحدی$/.test(t)) return "PORTFOLIO_TYPE";
  if (/^اوردر$/.test(t)) return "LIMIT_ORDER_TAB";
  if (/(افزایش|کاهش|بستن)\s*پرتفو/.test(named)) return "PORTFOLIO_CONTROL";
  if (/لغو\s*سفارش/.test(named)) return "CANCEL_ORDER";
  if (/(افزایش|کاهش|بستن)\s*پرتفو/.test(t)) return "PORTFOLIO_CONTROL";
  if (/لغو\s*سفارش/.test(t)) return "CANCEL_ORDER";
  if (/^بستن$/.test(t) || /بستن/.test(t)) {
    // «بستن» whose surrounding card is the portfolio card = close PORTFOLIO.
    let a: Element | null = el.parentElement;
    for (let i = 0; a && i < 6; i++, a = a.parentElement) {
      if (a.matches("tr, [role='row']")) return null; // inside a table row: judged by the row logic
      const at = norm(a.textContent);
      if (/پرتفوی شما|افزایش\s*پرتفو|کاهش\s*پرتفو|ارزش پرتفو|پرتفوی مسدود/.test(at)) return "PORTFOLIO_CLOSE";
    }
  }
  return null;
}

export type ControlHintField = "buyButton" | "sellButton" | "volumeInput";

export function findControlCandidate(doc: Document, field: ControlHintField): HintOutcome {
  const scope = /^ثبت سفارش$/;
  if (field === "volumeInput") {
    const labels = siteElements(doc).filter((e) => /^حجم$/.test(ownText(e)) && inScope(doc, e, scope));
    if (labels.length !== 1) return { ok: false, reason: labels.length ? "LABEL_AMBIGUOUS" : "LABEL_NOT_FOUND" };
    let a: Element | null = (labels[0] as Element).parentElement;
    for (let i = 0; a && i < 4; i++, a = a.parentElement) {
      const inputs = Array.from(a.querySelectorAll("input")).filter((e) => !isExtensionOwned(e) && !["button", "submit", "checkbox", "radio", "hidden"].includes(e.type));
      if (inputs.length === 1) return { ok: true, selector: selectorFor(inputs[0] as Element) };
      if (inputs.length > 1) return { ok: false, reason: "VALUE_AMBIGUOUS" };
    }
    return { ok: false, reason: "VALUE_NOT_FOUND" };
  }
  const text = field === "buyButton" ? "خرید" : "فروش";
  const btns = siteElements(doc).filter((e) => isButton(e) && norm(e.textContent) === text && inScope(doc, e, scope) && denyReason(e) === null);
  if (btns.length === 0) return { ok: false, reason: "LABEL_NOT_FOUND" };
  if (btns.length > 1) return { ok: false, reason: "LABEL_AMBIGUOUS" };
  return { ok: true, selector: selectorFor(btns[0] as Element) };
}

/** Site-owned page heading proving the demo mazaneh page (outside every extension element). */
export function findDemoHeading(doc: Document): Element | null {
  const hits = siteElements(doc).filter((e) => DEMO_PAGE_HEADING.test(ownText(e)));
  return hits.length >= 1 ? (hits[0] as Element) : null;
}
