/**
 * Reads calibrated, read-only fields from the DaryaGold page DOM.
 * Every read validates: selector present, exactly one match, not owned by this extension,
 * and a single valid number. Nothing here clicks or writes to the page.
 */
import { parseDisplayedNumber } from "../../core/market-data/parse";
import type { FieldRead } from "../../core/market-data/types";

/**
 * ≤1.3.0: the panel host id shared by EVERY older build. Two builds on one page removed each other's host
 * (see tests/multi-install.test.ts). From 1.3.1 this id is only RECOGNISED (as another build's panel), never
 * created and never removed.
 */
export const LEGACY_HOST_ID = "dg-latency-bot-host";
/** 1.3.1+: every panel host id starts with this prefix and continues with version + instance token. */
export const HOST_ID_PREFIX = "dg-bot-host-";
export const EXT_OWNED_ATTR = "data-dg-ext";
/** 1.3.1+: the version of the build that owns a panel host (shown in the conflict warning). */
export const EXT_VERSION_ATTR = "data-dg-ext-version";
/** Host id of one content-script instance: prefix + sanitised key (version, extension id, random token). */
export function hostIdFor(instanceKey: string): string {
  const k = instanceKey.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return HOST_ID_PREFIX + (k || "x");
}
/** Host id used when no instance key is given (unit tests). Production passes a per-instance key. */
export const EXT_HOST_ID = hostIdFor("dev");

/** Any DaryaGold-bot panel host of ANY build (≤1.3.0 shared id, 1.3.1+ prefixed ids, the owned attribute). */
const ANY_DG_PANEL = `#${LEGACY_HOST_ID}, [id^="${HOST_ID_PREFIX}"], [${EXT_OWNED_ATTR}]`;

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
  return el.closest(ANY_DG_PANEL) !== null;
}

/**
 * Panels of OTHER DaryaGold-bot builds (any version) on this page: every element matching any build's host
 * id or owned attribute that is not `own` and not inside it. Read-only: nothing here touches them.
 */
export function otherDgPanels(doc: Document, own: Element | null): Element[] {
  return Array.from(doc.querySelectorAll(ANY_DG_PANEL)).filter((e) => e !== own && !(own && own.contains(e)) && !e.parentElement?.closest(ANY_DG_PANEL));
}

/** Persian label of another build's panel, e.g. «1.2.1» or «1.3.0 یا قدیمی‌تر». */
export function dgPanelVersionFa(e: Element): string {
  return e.getAttribute(EXT_VERSION_ATTR) ?? (e.id === LEGACY_HOST_ID ? "1.3.0 یا قدیمی‌تر" : "نامشخص");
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
