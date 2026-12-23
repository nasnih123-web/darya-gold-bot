/**
 * Reads calibrated, read-only fields from the DaryaGold page DOM.
 * Every read validates: selector present, exactly one match, not owned by this extension,
 * and a single valid number. Nothing here clicks or writes to the page.
 */
import { parseDisplayedNumber } from "../../core/market-data/parse";
import type { FieldRead } from "../../core/market-data/types";

export const EXT_HOST_ID = "dg-latency-bot-host";
export const EXT_OWNED_ATTR = "data-dg-ext";

/** Read-only fields available for calibration in Phase 1 (no trade controls). */
export const READ_FIELDS = ["mazanehPrice", "spread", "totalBalance", "portfolioValue", "blockedAmount", "margin", "lineValue", "demoIndicator"] as const;
export type ReadField = (typeof READ_FIELDS)[number];
export type Calibration = Partial<Record<ReadField, string>>;

export const READ_FIELD_FA: Readonly<Record<ReadField, string>> = {
  mazanehPrice: "قیمت مظنه",
  spread: "اسپرد نمایش‌داده‌شده",
  lineValue: "مقدار هر خط",
  totalBalance: "موجودی کل",
  portfolioValue: "ارزش پرتفو",
  blockedAmount: "مبلغ مسدود",
  margin: "وجه تضمین",
  demoIndicator: "نشانهٔ دمو (اختیاری)",
};

export function isCalibration(x: unknown): x is Calibration {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  for (const [k, v] of Object.entries(x)) {
    if (!(READ_FIELDS as readonly string[]).includes(k)) return false;
    if (typeof v !== "string" || v.length === 0 || v.length > 500) return false;
  }
  return true;
}

export function isExtensionOwned(el: Element): boolean {
  return el.closest(`#${EXT_HOST_ID}, [${EXT_OWNED_ATTR}]`) !== null;
}

function safeQueryAll(root: ParentNode, selector: string): Element[] | null {
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return null; // invalid selector
  }
}

export function elementText(el: Element): string {
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") return (el as HTMLInputElement).value;
  return el.textContent ?? "";
}

/** Minimal CSS identifier escape (CSS.escape is not available in every test environment). */
export function cssEscape(value: string): string {
  return value.replace(/^\d|[^a-zA-Z0-9_\u00a0-\uffff-]/g, (c) => `\\${c.codePointAt(0)?.toString(16)} `);
}

export function readField(doc: Document, selector: string | undefined): FieldRead {
  if (!selector) return { status: "NOT_CALIBRATED", value: null, rawText: null, selector: null };
  const all = safeQueryAll(doc, selector);
  if (all === null) return { status: "INVALID", value: null, rawText: null, selector };
  const site = all.filter((e) => !isExtensionOwned(e));
  if (all.length > 0 && site.length === 0) return { status: "INSIDE_EXTENSION", value: null, rawText: null, selector };
  if (site.length === 0) return { status: "MISSING", value: null, rawText: null, selector };
  if (site.length > 1) return { status: "AMBIGUOUS", value: null, rawText: null, selector };
  const raw = elementText(site[0] as Element).trim();
  const p = parseDisplayedNumber(raw);
  if (p.ok) return { status: "OK", value: p.value, rawText: raw, selector };
  return { status: p.reason === "DASH" ? "DASH" : "INVALID", value: null, rawText: raw, selector };
}

export interface AccountSnapshot {
  readonly totalBalance: FieldRead;
  readonly portfolioValue: FieldRead;
  readonly blockedAmount: FieldRead;
  readonly margin: FieldRead;
}

export function readAccount(doc: Document, cal: Calibration): AccountSnapshot {
  return {
    totalBalance: readField(doc, cal.totalBalance),
    portfolioValue: readField(doc, cal.portfolioValue),
    blockedAmount: readField(doc, cal.blockedAmount),
    margin: readField(doc, cal.margin),
  };
}

/**
 * Builds a selector for a user-picked element during calibration. Prefers a stable id or
 * data-* attribute; otherwise a short structural path. The result is re-validated on every
 * read (uniqueness), so a selector that later matches 0 or >1 elements is never used.
 */
export function selectorFor(el: Element): string {
  if (el.id && !/\d{4,}/.test(el.id)) return `#${cssEscape(el.id)}`;
  for (const attr of ["data-testid", "data-test", "data-name", "name"]) {
    const v = el.getAttribute(attr);
    if (v) return `${el.tagName.toLowerCase()}[${attr}="${cssEscape(v)}"]`;
  }
  const parts: string[] = [];
  let node: Element | null = el;
  while (node && node !== el.ownerDocument.body && parts.length < 6) {
    let part = node.tagName.toLowerCase();
    const parent: Element | null = node.parentElement;
    if (parent) {
      const same = Array.from(parent.children).filter((c) => c.tagName === node?.tagName);
      if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
    }
    parts.unshift(part);
    if (node.id && !/\d{4,}/.test(node.id)) {
      parts[0] = `#${cssEscape(node.id)}`;
      break;
    }
    node = parent;
  }
  // Anchor a structural path at <body> so it cannot match a look-alike subtree elsewhere.
  if (node === el.ownerDocument.body) parts.unshift("body");
  return parts.join(" > ");
}
