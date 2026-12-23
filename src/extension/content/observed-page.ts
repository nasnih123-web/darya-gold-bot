/**
 * Label-anchored READ-ONLY readers for the DaryaGold demo-mazaneh page (1.2.1).
 *
 * Built from the read-only observation of the real logged-in page on 2026-12-24 01:20 Tehran
 * (docs/reports/REAL_PAGE_OBSERVATION_2026-12-24.md). The extension itself was NOT run on the real
 * page; the anchors below are the site's own visible labels as observed, and every read is validated
 * (site-owned, unique, parses as one number). Nothing here clicks, focuses or writes.
 *
 *  - readLabelledFields: «قیمت لحظه‌ای بازار», «اسپرد: N», «موجودی کل», «ارزش پرتفو», «پرتفوی مسدود»,
 *    «وجه تضمین», «مقدار هر خط» (values like "2,300,000تومان" — no space before تومان — parse).
 *  - readPortfolioType: «نوع پرتفو» toggle «یک واحدی» / «نیم واحدی». The meaning of half-unit for
 *    margin/line value is NOT confirmed by the owner ⇒ only UNIT may enter (HALF_UNIT and UNKNOWN block).
 *  - readOrderCard: «ثبت سفارش» tabs «سریع»/«اوردر» (only «سریع» allowed for actions), «حجم»,
 *    «حد ضرر», «حد سود», «خرید», «فروش» (presence only).
 *  - parseOrderBook: «سفارش ها» panel; ask rows above / bid rows below the «قیمت لحظه‌ای» divider.
 *    The DOM concatenates a Persian-digit quantity with a Latin-digit price ("۵53026"). The result is
 *    an OBSERVED quote (label OBSERVED_ORDER_BOOK), never an executable/confirmed price, and it does
 *    NOT change the cost model (round trip stays the owner's 12 lines).
 */
import { parseDisplayedNumber } from "../../core/market-data/parse";
import type { FieldRead } from "../../core/market-data/types";
import { findReadCandidate, norm, ownText } from "./hints";
import { isExtensionOwned, readField, type ReadField } from "./page-reader";

const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META"]);

function siteElements(root: ParentNode): Element[] {
  return Array.from(root.querySelectorAll("*")).filter((e) => !SKIP.has(e.tagName) && !isExtensionOwned(e));
}

const isHidden = (el: Element): boolean => el.closest("[hidden], [aria-hidden='true'], [style*='display: none'], [style*='display:none']") !== null;

/** Smallest ancestor (≤ maxUp levels) of `el` that also contains an element whose own text matches `re`. */
function scopeOf(el: Element, re: RegExp, maxUp = 8): Element | null {
  let a: Element | null = el.parentElement;
  for (let i = 0; a && i < maxUp; i++, a = a.parentElement) if (siteElements(a).some((e) => re.test(ownText(e)))) return a;
  return null;
}

/** The card titled `title`: the smallest ancestor of the (unique, visible) title that also holds `mustContain`. */
function cardRoot(doc: Document, title: RegExp, mustContain: RegExp): Element | null {
  const t = siteElements(doc.body ?? doc.documentElement).filter((e) => title.test(ownText(e)) && !isHidden(e));
  if (t.length !== 1) return null;
  return scopeOf(t[0] as Element, mustContain, 6);
}

/** Another card's title inside `scope` means the scope is the page, not one card. */
const OTHER_CARD_TITLES = /^(ثبت سفارش|سفارش ?ها|سفارش ?های من)$/;

// ───────────────────────────── selection of toggles / tabs ─────────────────────────────

/** true / false when the site marks selection in a recognised way; null when it does not say. */
export function selectionOf(el: Element): boolean | null {
  for (const attr of ["aria-selected", "aria-pressed", "aria-checked"]) {
    const v = el.getAttribute(attr);
    if (v === "true") return true;
    if (v === "false") return false;
  }
  const cur = el.getAttribute("aria-current");
  if (cur && cur !== "false") return true;
  const ds = el.getAttribute("data-state");
  if (ds === "active" || ds === "on" || ds === "checked") return true;
  if (ds === "inactive" || ds === "off" || ds === "unchecked") return false;
  const radio = el.matches("input[type='radio']") ? (el as HTMLInputElement) : (el.querySelector("input[type='radio']") as HTMLInputElement | null);
  if (radio) return radio.checked;
  if (/\b(active|selected|checked|is-active|current)\b/i.test(el.getAttribute("class") ?? "")) return true;
  return null;
}

function pickSelected<T extends string>(candidates: ReadonlyArray<{ readonly el: Element; readonly value: T }>): T | "UNKNOWN" {
  const sel = candidates.map((c) => ({ ...c, s: selectionOf(c.el) }));
  const on = sel.filter((c) => c.s === true);
  if (on.length === 1) return (on[0] as { value: T }).value;
  return "UNKNOWN";
}

// ───────────────────────────── labelled numeric fields ─────────────────────────────

export const LABELLED_FIELDS = ["mazanehPrice", "spread", "totalBalance", "portfolioValue", "blockedAmount", "margin", "lineValue"] as const satisfies readonly ReadField[];
export type LabelledField = (typeof LABELLED_FIELDS)[number];

export interface LabelledRead extends FieldRead {
  readonly anchor: "LABEL";
  readonly hint: string | null;
}

/** Reads every labelled field by its observed label (validated read; not a calibration). */
export function readLabelledFields(doc: Document): Record<LabelledField, LabelledRead> {
  const out = {} as Record<LabelledField, LabelledRead>;
  for (const f of LABELLED_FIELDS) {
    const c = findReadCandidate(doc, f);
    if (!c.ok) out[f] = { status: "MISSING", value: null, rawText: null, selector: null, anchor: "LABEL", hint: c.reason };
    else out[f] = { ...readField(doc, c.selector), anchor: "LABEL", hint: null };
  }
  return out;
}

// ───────────────────────────── «نوع پرتفو» ─────────────────────────────

export type PortfolioType = "UNIT" | "HALF_UNIT" | "UNKNOWN";
export const PORTFOLIO_TYPE_FA: Readonly<Record<PortfolioType, string>> = {
  UNIT: "یک واحدی",
  HALF_UNIT: "نیم واحدی — معنای آن برای وجه تضمین/ارزش خط تأیید نشده؛ ورود ممنوع تا تأیید مالک",
  UNKNOWN: "نامشخص (انتخاب «یک واحدی»/«نیم واحدی» از روی صفحه خوانده نشد) — ورود ممنوع",
};

export function readPortfolioType(doc: Document): PortfolioType {
  const labels = siteElements(doc.body ?? doc.documentElement).filter((e) => /^نوع پرتفو$/.test(ownText(e)) && !isHidden(e));
  if (labels.length !== 1) return "UNKNOWN";
  const label = labels[0] as Element;
  const card = scopeOf(label, /^پرتفوی شما$/);
  if (!card || siteElements(card).some((e) => OTHER_CARD_TITLES.test(ownText(e)))) return "UNKNOWN";
  const chain: Element[] = [];
  for (let p = label.parentElement; p && chain.length < 3; p = p.parentElement) chain.push(p);
  for (const here of chain) {
    const unit = siteElements(here).filter((e) => norm(e.textContent) === "یک واحدی");
    const half = siteElements(here).filter((e) => norm(e.textContent) === "نیم واحدی");
    if (unit.length === 0 && half.length === 0) continue;
    // Deepest text holder (document order ⇒ last), lifted to its control (button/label/role) when there is one.
    const ctl = (xs: Element[]): Element | null => {
      const leaf = xs[xs.length - 1] ?? null;
      return leaf?.closest("button, label, [role='button'], [role='tab'], [role='radio'], [aria-pressed], [aria-selected], [aria-checked]") ?? leaf;
    };
    const u = ctl(unit);
    const h = ctl(half);
    if (!u || !h || u === h) return "UNKNOWN";
    return pickSelected<PortfolioType>([
      { el: u, value: "UNIT" },
      { el: h, value: "HALF_UNIT" },
    ]);
  }
  return "UNKNOWN";
}

// ───────────────────────────── «ثبت سفارش» ─────────────────────────────

export type OrderTab = "QUICK" | "ORDER" | "UNKNOWN";
export const ORDER_TAB_FA: Readonly<Record<OrderTab, string>> = {
  QUICK: "سریع",
  ORDER: "اوردر — فقط «سریع» برای اقدام مجاز است",
  UNKNOWN: "زبانهٔ فعال «سریع»/«اوردر» نامشخص — اقدام ممنوع",
};

export interface OrderCardRead {
  readonly found: boolean;
  readonly tab: OrderTab;
  readonly volumeInput: boolean;
  readonly stopLossInput: boolean;
  readonly takeProfitInput: boolean;
  readonly buyButton: boolean;
  readonly sellButton: boolean;
}

function labelledInput(card: Element, label: RegExp): boolean {
  const ls = siteElements(card).filter((e) => label.test(ownText(e)));
  if (ls.length !== 1) return false;
  let a: Element | null = (ls[0] as Element).parentElement;
  for (let i = 0; a && i < 3; i++, a = a.parentElement) {
    const ins = Array.from(a.querySelectorAll("input")).filter((e) => !isExtensionOwned(e) && !["button", "submit", "checkbox", "radio", "hidden"].includes(e.type));
    if (ins.length === 1) return true;
    if (ins.length > 1) return false;
  }
  return false;
}

export function readOrderCard(doc: Document): OrderCardRead {
  const card = cardRoot(doc, /^ثبت سفارش$/, /^حجم$/);
  if (!card) return { found: false, tab: "UNKNOWN", volumeInput: false, stopLossInput: false, takeProfitInput: false, buyButton: false, sellButton: false };
  const btn = (t: string) => siteElements(card).filter((e) => norm(e.textContent) === t && (e.tagName === "BUTTON" || e.getAttribute("role") === "button" || e.getAttribute("role") === "tab"));
  const quick = siteElements(card).filter((e) => norm(e.textContent) === "سریع" && (e.tagName === "BUTTON" || /^(tab|button)$/.test(e.getAttribute("role") ?? "")));
  const order = siteElements(card).filter((e) => norm(e.textContent) === "اوردر" && (e.tagName === "BUTTON" || /^(tab|button)$/.test(e.getAttribute("role") ?? "")));
  const tab: OrderTab =
    quick.length === 1 && order.length === 1
      ? pickSelected<OrderTab>([
          { el: quick[0] as Element, value: "QUICK" },
          { el: order[0] as Element, value: "ORDER" },
        ])
      : "UNKNOWN";
  return {
    found: true,
    tab,
    volumeInput: labelledInput(card, /^حجم$/),
    stopLossInput: labelledInput(card, /^حد ضرر$/),
    takeProfitInput: labelledInput(card, /^حد سود$/),
    buyButton: btn("خرید").length === 1,
    sellButton: btn("فروش").length === 1,
  };
}

// ───────────────────────────── «سفارش ها» order book ─────────────────────────────

export interface BookLevel {
  readonly price: number;
  readonly quantity: number;
}

export type OrderBookStatus = "OK" | "NOT_FOUND" | "NO_DIVIDER" | "EMPTY_SIDE" | "CROSSED";

export interface ObservedOrderBook {
  /** Always OBSERVED_ORDER_BOOK: displayed levels, not an executable or confirmed quote. */
  readonly label: "OBSERVED_ORDER_BOOK";
  readonly executableConfirmed: false;
  readonly status: OrderBookStatus;
  readonly asks: readonly BookLevel[];
  readonly bids: readonly BookLevel[];
  readonly bestAsk: number | null;
  readonly bestBid: number | null;
  /** bestAsk − bestBid in mazaneh points (lines); observational only. */
  readonly widthLines: number | null;
  /** The «قیمت لحظه‌ای» value printed on the divider. */
  readonly dividerPrice: number | null;
  /** Median step between adjacent levels on the same side (observed 3 = the «اسپرد» chip). */
  readonly levelStep: number | null;
  /** True when bestBid ≤ dividerPrice ≤ bestAsk (the book and the mid are not always in sync). */
  readonly dividerInside: boolean | null;
  readonly unparsedRows: number;
}

const PERSIAN_DIGITS = /[۰-۹٠-٩]/;
const LATIN_DIGITS = /[0-9]/;
const ONLY_NUMERIC = /^[0-9۰-۹٠-٩,٬٫.\s|]+$/;

function num(s: string): number | null {
  const p = parseDisplayedNumber(s);
  return p.ok ? p.value : null;
}

/**
 * Splits one row's text into {quantity, price}. Handles the observed concatenation of a Persian-digit
 * quantity and a Latin-digit price ("۵53026" → 5 | 53026) in either order, separate cells, or a "|".
 * `mid` (the divider value) disambiguates two same-script cells: the value near mid is the price.
 */
export function splitBookRow(cellsText: readonly string[], mid: number | null): BookLevel | null {
  const parts = cellsText.map((t) => norm(t)).filter((t) => t !== "");
  let a: string | null = null;
  let b: string | null = null;
  if (parts.length === 2) [a, b] = parts as [string, string];
  else if (parts.length === 1) {
    const t = (parts[0] as string).replace(/\s*\|\s*/g, " ");
    if (!ONLY_NUMERIC.test(t)) return null;
    const ws = t.split(" ").filter(Boolean);
    if (ws.length === 2) [a, b] = ws as [string, string];
    else {
      // No separator: split at the digit-script boundary.
      const m = /^([۰-۹٠-٩][۰-۹٠-٩,٬]*)([0-9][0-9,]*)$/.exec(t) ?? /^([0-9][0-9,]*)([۰-۹٠-٩][۰-۹٠-٩,٬]*)$/.exec(t);
      if (!m) return null;
      [a, b] = [m[1] as string, m[2] as string];
    }
  } else return null;
  if (!ONLY_NUMERIC.test(a) || !ONLY_NUMERIC.test(b)) return null;
  const na = num(a);
  const nb = num(b);
  if (na === null || nb === null) return null;
  const aP = PERSIAN_DIGITS.test(a) && !LATIN_DIGITS.test(a);
  const bP = PERSIAN_DIGITS.test(b) && !LATIN_DIGITS.test(b);
  let price: number;
  let quantity: number;
  if (mid !== null && Math.abs(na - mid) <= mid * 0.05 !== Math.abs(nb - mid) <= mid * 0.05) {
    price = Math.abs(na - mid) <= mid * 0.05 ? na : nb;
    quantity = price === na ? nb : na;
  } else if (aP !== bP) {
    // Observed rendering: quantity in Persian digits, price in Latin digits.
    quantity = aP ? na : nb;
    price = aP ? nb : na;
  } else if (mid === null) {
    // Column order «مقدار | قیمت» (observed DOM order: quantity first).
    quantity = na;
    price = nb;
  } else return null;
  if (!(price > 0) || !(quantity >= 0) || !Number.isInteger(quantity)) return null;
  return { price, quantity };
}

const DIVIDER = /^قیمت لحظه ?ای$/;

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
}

export function parseOrderBook(doc: Document): ObservedOrderBook {
  const empty = (status: OrderBookStatus, extra: Partial<ObservedOrderBook> = {}): ObservedOrderBook => ({
    label: "OBSERVED_ORDER_BOOK",
    executableConfirmed: false,
    status,
    asks: [],
    bids: [],
    bestAsk: null,
    bestBid: null,
    widthLines: null,
    dividerPrice: null,
    levelStep: null,
    dividerInside: null,
    unparsedRows: 0,
    ...extra,
  });
  const titles = siteElements(doc.body ?? doc.documentElement).filter((e) => /^سفارش ?ها$/.test(ownText(e)) && !isHidden(e));
  if (titles.length !== 1) return empty("NOT_FOUND");
  const scope = scopeOf(titles[0] as Element, DIVIDER, 6);
  if (!scope) return empty("NO_DIVIDER");
  const dividers = siteElements(scope).filter((e) => DIVIDER.test(ownText(e)));
  if (dividers.length !== 1) return empty("NO_DIVIDER");
  const divider = dividers[0] as Element;
  // Divider row = the divider's parent (label + value); its value is the only number in it.
  const dividerRow = divider.parentElement ?? divider;
  const dividerPrice = num(norm(dividerRow.textContent).replace(/قیمت لحظه ?ای/, "").replace(/[\u200c]/g, ""));
  const before = (e: Element) => (e.compareDocumentPosition(dividerRow) & 4) !== 0; // dividerRow FOLLOWS e
  const asks: BookLevel[] = [];
  const bids: BookLevel[] = [];
  let unparsed = 0;
  // Row candidates: innermost elements whose whole text is numeric and that are not inside the divider row.
  const all = siteElements(scope).filter((e) => !dividerRow.contains(e) && !e.contains(dividerRow) && e !== titles[0] && !isHidden(e));
  const numeric = all.filter((e) => {
    const t = norm(e.textContent);
    return t !== "" && ONLY_NUMERIC.test(t) && /[0-9۰-۹٠-٩]/.test(t);
  });
  // A row is a numeric leaf (concatenated "۵53026") or a numeric element of exactly two numeric leaf cells;
  // when both a row and its cells qualify, the outer one (the row) wins.
  const leaf = (e: Element) => e.children.length === 0;
  const cand = numeric.filter((e) => leaf(e) || (e.children.length === 2 && Array.from(e.children).every((c) => leaf(c) && numeric.includes(c))));
  const rows = cand.filter((e) => !cand.some((o) => o !== e && o.contains(e)));
  for (const r of rows) {
    const kids = Array.from(r.children).filter((c) => !isExtensionOwned(c));
    const texts = kids.length >= 2 ? kids.map((k) => k.textContent ?? "") : [r.textContent ?? ""];
    const lvl = splitBookRow(texts, dividerPrice);
    if (!lvl) {
      unparsed++;
      continue;
    }
    (before(r) ? asks : bids).push(lvl);
  }
  if (!asks.length || !bids.length) return empty("EMPTY_SIDE", { asks, bids, dividerPrice, unparsedRows: unparsed });
  const bestAsk = Math.min(...asks.map((l) => l.price));
  const bestBid = Math.max(...bids.map((l) => l.price));
  const steps = (xs: readonly BookLevel[]) => {
    const p = [...new Set(xs.map((l) => l.price))].sort((x, y) => x - y);
    return p.slice(1).map((v, i) => v - (p[i] as number));
  };
  const levelStep = median([...steps(asks), ...steps(bids)]);
  const status: OrderBookStatus = bestAsk > bestBid ? "OK" : "CROSSED";
  return {
    label: "OBSERVED_ORDER_BOOK",
    executableConfirmed: false,
    status,
    asks,
    bids,
    bestAsk,
    bestBid,
    widthLines: bestAsk - bestBid,
    dividerPrice,
    levelStep,
    dividerInside: dividerPrice === null ? null : bestBid <= dividerPrice && dividerPrice <= bestAsk,
    unparsedRows: unparsed,
  };
}
