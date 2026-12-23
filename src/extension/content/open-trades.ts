/**
 * «معاملات باز» (open trades) table recognition and the trade-row CLOSE button (spec §14).
 *
 * The real open-trades row has NOT been seen yet (owner screenshots show only the «اوردرها» tab with
 * an empty list). Nothing here is guessed from the real DOM: the close button is never suggested
 * automatically. The user must pick it inside an «معاملات باز» row while a trade is open; the pick
 * is accepted only when:
 *   - the element is site-owned, not on the denylist (portfolio «بستن», «افزایش/کاهش پرتفو»,
 *     «لغو سفارش»), and says «بستن …»/close or is icon-only;
 *   - its nearest row (tr / [role=row]) lies inside a table that belongs to an «معاملات باز» tab or
 *     heading (and that tab is the selected one when the site marks selection);
 *   - the table has «نوع» and «مقدار» header columns (to match side and volume, §14 rule 2);
 *   - no portfolio marker («پرتفوی شما», «ارزش پرتفو», «افزایش پرتفو», …) lies between the row and
 *     the open-trades container.
 *
 * 1.2.1 (real page observed read-only 2026-12-24, still with NO open row): the «معاملات باز» headers are
 * نوع | مقدار | قیمت | زمان | سود/زیان | قیمت حراج | حد سود | حد ضرر | ویرایش | بستن معامله and the empty
 * state is «شما هیچ معامله بازی ندارید». The close button must sit in the «بستن معامله» column of THAT row
 * (never «ویرایش» or any other cell); a table without that header column is refused. The button's own text
 * in a real row is still unseen ⇒ owner calibration on a real open row remains REQUIRED.
 *
 * Only `resolveTradeClose` returns an Element; it is imported solely by the click executor
 * (dom-actuator.ts) — see safety.test.ts. Everything else returns statuses and texts.
 */
import { parseDisplayedNumber } from "../../core/market-data/parse";
import type { Side } from "../../core/accounting/costs";
import { denyReason, norm, ownText } from "./hints";
import { isExtensionOwned, selectorFor } from "./page-reader";

export const OPEN_TRADES_LABEL = /^معاملات باز$/;
/** Observed header row of «معاملات باز» (2026-12-24). */
export const OPEN_TRADES_HEADERS_OBSERVED = ["نوع", "مقدار", "قیمت", "زمان", "سود/زیان", "قیمت حراج", "حد سود", "حد ضرر", "ویرایش", "بستن معامله"] as const;
export const CLOSE_COLUMN = "بستن معامله";
/** Observed empty state of «معاملات باز». */
export const OPEN_TRADES_EMPTY = /شما هیچ معامله بازی ندارید/;
const OTHER_TABS = /^(اوردرها|تاریخچه)$/;
const PORTFOLIO_MARKER = /^(پرتفوی شما|ارزش پرتفو|پرتفوی مسدود|افزایش پرتفو|کاهش پرتفو|موجودی کل)$/;
const ROW_SEL = "tr, [role='row']";
const TABLE_SEL = "table, [role='table'], [role='grid']";
const SIDE_FA: Readonly<Record<string, Side>> = { خرید: "BUY", فروش: "SELL" };

export type TradeCloseStatus =
  | "OK"
  | "NOT_CALIBRATED"
  | "INSIDE_EXTENSION"
  | "DENYLIST"
  | "WRONG_TEXT"
  | "NO_ROW"
  | "NOT_IN_OPEN_TRADES"
  | "OPEN_TAB_NOT_SELECTED"
  | "IN_PORTFOLIO_CARD"
  | "NO_HEADER"
  | "NO_CLOSE_COLUMN"
  | "WRONG_COLUMN"
  | "NO_OPEN_ROWS"
  | "HEADER_ROW"
  | "NO_OPEN_TRADES_TABLE"
  | "AMBIGUOUS_TABLE"
  | "NO_MATCHING_ROW"
  | "AMBIGUOUS_ROW"
  | "BUTTON_MISSING"
  | "CHANGED"
  | "DISABLED";

export const TRADE_CLOSE_STATUS_FA: Readonly<Record<TradeCloseStatus, string>> = {
  OK: "معتبر",
  NOT_CALIBRATED: "کالیبره نشده — بستن ممکن نیست، پس ورود هم ممنوع است",
  INSIDE_EXTENSION: "متعلق به افزونه",
  DENYLIST: "فهرست ممنوع (بستن/افزایش/کاهش پرتفو یا لغو سفارش)",
  WRONG_TEXT: "متن دکمه «بستن» یا آیکون نیست",
  NO_ROW: "داخل ردیف جدول نیست",
  NOT_IN_OPEN_TRADES: "ردیف داخل جدول «معاملات باز» نیست",
  OPEN_TAB_NOT_SELECTED: "زبانهٔ «معاملات باز» انتخاب‌شده نیست",
  IN_PORTFOLIO_CARD: "داخل کارت «پرتفوی شما» — رد شد",
  NO_HEADER: "ستون‌های «نوع» و «مقدار» پیدا نشد",
  NO_CLOSE_COLUMN: "ستون «بستن معامله» در سرستون جدول نیست",
  WRONG_COLUMN: "دکمه در ستون «بستن معامله» همان ردیف نیست (مثلاً «ویرایش»)",
  NO_OPEN_ROWS: "«شما هیچ معامله بازی ندارید» — ردیف بازی وجود ندارد",
  HEADER_ROW: "ردیف سرستون است",
  NO_OPEN_TRADES_TABLE: "جدول «معاملات باز» پیدا نشد",
  AMBIGUOUS_TABLE: "بیش از یک جدول «معاملات باز»",
  NO_MATCHING_ROW: "ردیفی با همین جهت و حجم پیدا نشد",
  AMBIGUOUS_ROW: "بیش از یک ردیف با همین جهت و حجم",
  BUTTON_MISSING: "دکمه در ردیف پیدا نشد",
  CHANGED: "دکمهٔ ردیف با اثر انگشت کالیبراسیون نمی‌خواند",
  DISABLED: "دکمه غیرفعال است",
};

/** Stored calibration of the trade-row close button (a TEMPLATE; re-identified in the row at click time). */
export interface TradeCloseCalibration {
  readonly tag: string;
  /** Normalised own text (≤ 40 chars); may be empty for an icon-only button. */
  readonly text: string;
  /** Child-index path from the row element to the button. */
  readonly pathInRow: readonly number[];
  /** Normalised header texts of the open-trades table at pick time. */
  readonly header: readonly string[];
  /** Diagnostic only (never used to find the element). */
  readonly selectorAtPick: string;
  readonly pickedAtUtcMs: number;
}

export function isTradeCloseCalibration(x: unknown): x is TradeCloseCalibration {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  return (
    typeof c["tag"] === "string" &&
    typeof c["text"] === "string" &&
    Array.isArray(c["pathInRow"]) &&
    (c["pathInRow"] as unknown[]).length > 0 &&
    (c["pathInRow"] as unknown[]).every((n) => Number.isInteger(n) && (n as number) >= 0) &&
    Array.isArray(c["header"]) &&
    (c["header"] as unknown[]).every((h) => typeof h === "string") &&
    typeof c["selectorAtPick"] === "string" &&
    typeof c["pickedAtUtcMs"] === "number"
  );
}

const ntext = (el: Element | null | undefined): string => norm(el?.textContent).slice(0, 40);
const closeTextOk = (t: string): boolean => /^بستن( معامله)?$|^close( trade)?$/i.test(t) || (t.length <= 2 && !/[\p{L}\p{N}]{2}/u.test(t));

function isSelectedTab(el: Element): boolean | null {
  const a = el.getAttribute("aria-selected") ?? el.closest("[aria-selected]")?.getAttribute("aria-selected") ?? null;
  if (a === "true") return true;
  if (a === "false") return false;
  const cls = `${el.getAttribute("class") ?? ""} ${el.parentElement?.getAttribute("class") ?? ""}`;
  if (/\b(active|selected|is-active)\b/i.test(cls)) return true;
  return null;
}

const isHidden = (el: Element): boolean => el.closest("[hidden], [aria-hidden='true'], [style*='display: none'], [style*='display:none']") !== null;

interface OpenTradesTable {
  readonly table: Element;
  /** Smallest ancestor holding both the «معاملات باز» label and the table. */
  readonly scope: Element;
  readonly label: Element;
  readonly selected: boolean | null;
  readonly otherSelected: boolean;
}

function siteLabels(doc: Document, re: RegExp): Element[] {
  const out: Element[] = [];
  const w = doc.createTreeWalker(doc.body ?? doc.documentElement, 1);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const e = n as Element;
    if (isExtensionOwned(e)) continue;
    if (re.test(ownText(e))) out.push(e);
  }
  return out;
}

/** Every table that belongs to an «معاملات باز» label (tab or heading), with selection info. */
function openTradesTables(doc: Document): OpenTradesTable[] {
  const out: OpenTradesTable[] = [];
  for (const label of siteLabels(doc, OPEN_TRADES_LABEL)) {
    const chain: Element[] = [];
    for (let p = label.parentElement; p && chain.length < 6; p = p.parentElement) chain.push(p);
    for (const here of chain) {
      // Only tables currently shown: a tab UI keeps the other panes («اوردرها», «تاریخچه») hidden.
      const tables = Array.from(here.querySelectorAll(TABLE_SEL)).filter((t) => !isExtensionOwned(t) && !t.parentElement?.closest(TABLE_SEL) && !isHidden(t));
      if (tables.length === 0) continue;
      const others = Array.from(here.querySelectorAll("*")).filter((e) => OTHER_TABS.test(ownText(e)));
      const otherSelected = others.some((o) => isSelectedTab(o) === true);
      const scope = here;
      for (const t of tables) if (!out.some((o) => o.table === t)) out.push({ table: t, scope, label, selected: isSelectedTab(label), otherSelected });
      break;
    }
  }
  return out;
}

function headerTexts(table: Element): string[] {
  const ths = Array.from(table.querySelectorAll("th, [role='columnheader']"));
  if (ths.length) return ths.map((h) => ntext(h));
  return [];
}

/** The observed empty-state row («شما هیچ معامله بازی ندارید»), or any single-cell spanning row. */
function isEmptyStateRow(row: Element): boolean {
  if (OPEN_TRADES_EMPTY.test(norm(row.textContent))) return true;
  const cs = Array.from(row.children);
  return cs.length === 1 && Number((cs[0] as Element).getAttribute("colspan") ?? "1") > 1;
}

function dataRows(table: Element): Element[] {
  return Array.from(table.querySelectorAll(ROW_SEL)).filter((r) => !r.closest("thead") && r.querySelectorAll("th, [role='columnheader']").length === 0 && !isEmptyStateRow(r));
}

function hasEmptyState(table: Element): boolean {
  return Array.from(table.querySelectorAll(ROW_SEL)).some((r) => isEmptyStateRow(r));
}

/** Index of the row cell that contains `el` (−1 when none). */
function cellIndexOf(row: Element, el: Element): number {
  return cells(row).findIndex((c) => c.contains(el));
}

function cells(row: Element): Element[] {
  return Array.from(row.children).filter((c) => c.matches("td, th, [role='cell'], [role='gridcell']") || row.tagName !== "TR");
}

function portfolioBetween(row: Element, scope: Element): boolean {
  // Any portfolio marker inside the scope that also contains the row ⇒ the row is in/next to the portfolio card.
  return Array.from(scope.querySelectorAll("*")).some((e) => PORTFOLIO_MARKER.test(ownText(e)) && !isExtensionOwned(e)) || PORTFOLIO_MARKER.test(norm(row.textContent));
}

function pathFrom(row: Element, el: Element): number[] | null {
  const path: number[] = [];
  let n: Element | null = el;
  while (n && n !== row) {
    const p: Element | null = n.parentElement;
    if (!p) return null;
    path.unshift(Array.from(p.children).indexOf(n));
    n = p;
  }
  return n === row ? path : null;
}

function follow(row: Element, path: readonly number[]): Element | null {
  let n: Element | null = row;
  for (const i of path) {
    n = n?.children.item(i) ?? null;
    if (!n) return null;
  }
  return n;
}

const isDisabled = (el: Element): boolean => (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true";

export interface RowFacts {
  readonly side: Side | null;
  readonly volume: number | null;
  readonly text: string;
}

function rowPrice(row: Element, header: readonly string[]): number | null {
  const i = header.indexOf("قیمت");
  if (i < 0) return null;
  const p = parseDisplayedNumber(cells(row)[i]?.textContent ?? null);
  return p.ok ? p.value : null;
}

/** Side and volume of a data row from the «نوع» / «مقدار» columns. */
export function rowFacts(row: Element, header: readonly string[]): RowFacts {
  const iType = header.indexOf("نوع");
  const iVol = header.indexOf("مقدار");
  const cs = cells(row);
  const sideText = iType >= 0 ? ntext(cs[iType]) : "";
  const volParsed = iVol >= 0 ? parseDisplayedNumber(cs[iVol]?.textContent ?? null) : null;
  return { side: SIDE_FA[sideText] ?? null, volume: volParsed && volParsed.ok ? volParsed.value : null, text: ntext(row) };
}

/** Validates a USER-PICKED element as the trade-row close button and builds its calibration. */
export function fingerprintTradeClose(doc: Document, el: Element, nowUtcMs: number): { ok: true; cal: TradeCloseCalibration } | { ok: false; status: TradeCloseStatus } {
  if (isExtensionOwned(el)) return { ok: false, status: "INSIDE_EXTENSION" };
  if (denyReason(el) !== null) return { ok: false, status: "DENYLIST" };
  const text = ntext(el);
  if (!closeTextOk(text)) return { ok: false, status: "WRONG_TEXT" };
  const row = el.closest(ROW_SEL);
  if (!row) return { ok: false, status: "NO_ROW" };
  if (row.closest("thead") || row.querySelector("th, [role='columnheader']")) return { ok: false, status: "HEADER_ROW" };
  const t = openTradesTables(doc).find((x) => x.table.contains(row));
  if (!t) return { ok: false, status: "NOT_IN_OPEN_TRADES" };
  if (t.selected === false || (t.selected === null && t.otherSelected)) return { ok: false, status: "OPEN_TAB_NOT_SELECTED" };
  if (portfolioBetween(row, t.scope)) return { ok: false, status: "IN_PORTFOLIO_CARD" };
  const header = headerTexts(t.table);
  if (!header.includes("نوع") || !header.includes("مقدار")) return { ok: false, status: "NO_HEADER" };
  const iClose = header.indexOf(CLOSE_COLUMN);
  if (iClose < 0) return { ok: false, status: "NO_CLOSE_COLUMN" };
  if (cellIndexOf(row, el) !== iClose) return { ok: false, status: "WRONG_COLUMN" };
  const path = pathFrom(row, el);
  if (!path || path.length === 0) return { ok: false, status: "NO_ROW" };
  return { ok: true, cal: { tag: el.tagName, text, pathInRow: path, header, selectorAtPick: selectorFor(el), pickedAtUtcMs: nowUtcMs } };
}

export interface CloseCandidate {
  readonly row: string;
  readonly side: Side | null;
  readonly volume: number | null;
  readonly rejected: string | null;
}

export type TradeCloseResolution =
  | { readonly ok: true; readonly el: Element; readonly candidates: readonly CloseCandidate[] }
  | { readonly ok: false; readonly status: TradeCloseStatus; readonly candidates: readonly CloseCandidate[] };

/**
 * Re-identifies the close button IN THE ROW OF THIS POSITION, now (spec §14). Exactly one
 * open-trades table, exactly one data row whose side and volume match, the button at the calibrated
 * path with the calibrated tag/text, not on the denylist, enabled. Every candidate row and its
 * rejection reason is returned for the error report. Imported only by the click executor.
 */
export function resolveTradeClose(doc: Document, cal: TradeCloseCalibration | undefined | null, want: { side: Side; volume: number; entryPrice?: number }): TradeCloseResolution {
  const candidates: CloseCandidate[] = [];
  if (!cal || !isTradeCloseCalibration(cal)) return { ok: false, status: "NOT_CALIBRATED", candidates };
  const tables = openTradesTables(doc).filter((t) => t.selected !== false && !(t.selected === null && t.otherSelected));
  if (tables.length === 0) return { ok: false, status: "NO_OPEN_TRADES_TABLE", candidates };
  if (tables.length > 1) return { ok: false, status: "AMBIGUOUS_TABLE", candidates };
  const t = tables[0] as OpenTradesTable;
  const header = headerTexts(t.table);
  if (!header.includes("نوع") || !header.includes("مقدار")) return { ok: false, status: "NO_HEADER", candidates };
  const iClose = header.indexOf(CLOSE_COLUMN);
  if (iClose < 0) return { ok: false, status: "NO_CLOSE_COLUMN", candidates };
  const rows = dataRows(t.table);
  if (rows.length === 0 && hasEmptyState(t.table)) return { ok: false, status: "NO_OPEN_ROWS", candidates };
  const matches: Element[] = [];
  for (const row of rows) {
    const f = rowFacts(row, header);
    let rejected: string | null = null;
    if (portfolioBetween(row, t.scope)) rejected = "IN_PORTFOLIO_CARD";
    else if (f.side !== want.side) rejected = `side ${f.side ?? "?"} ≠ ${want.side}`;
    else if (f.volume === null || Math.abs(f.volume - want.volume) > 1e-9) rejected = `volume ${f.volume ?? "?"} ≠ ${want.volume}`;
    else if (want.entryPrice !== undefined && rowPrice(row, header) !== want.entryPrice) rejected = `price ${rowPrice(row, header) ?? "?"} ≠ ${want.entryPrice}`;
    else {
      const b = follow(row, cal.pathInRow);
      if (!b) rejected = "BUTTON_MISSING";
      else if (isExtensionOwned(b)) rejected = "INSIDE_EXTENSION";
      else if (denyReason(b) !== null) rejected = `DENYLIST ${denyReason(b)}`;
      else if (cellIndexOf(row, b) !== iClose) rejected = "WRONG_COLUMN";
      else if (b.tagName !== cal.tag || ntext(b) !== cal.text || !closeTextOk(ntext(b))) rejected = "CHANGED";
      else if (isDisabled(b)) rejected = "DISABLED";
      else matches.push(b);
    }
    candidates.push({ row: f.text, side: f.side, volume: f.volume, rejected });
  }
  if (matches.length === 0) {
    const only = candidates.filter((c) => c.rejected && !/^side|^volume|^price/.test(c.rejected));
    const st: TradeCloseStatus = only.length === 1 && only[0]?.rejected ? ((only[0].rejected.split(" ")[0] as TradeCloseStatus) in TRADE_CLOSE_STATUS_FA ? (only[0].rejected.split(" ")[0] as TradeCloseStatus) : "NO_MATCHING_ROW") : "NO_MATCHING_ROW";
    return { ok: false, status: st, candidates };
  }
  // 1.3 copier: rows with the SAME side, volume AND entry price are economically identical, so the first one
  // is as good as any other. Without an entry price (latency-bot path) several matches stay AMBIGUOUS.
  if (matches.length > 1 && want.entryPrice === undefined) return { ok: false, status: "AMBIGUOUS_ROW", candidates };
  return { ok: true, el: matches[0] as Element, candidates };
}

/** Status-only view for the panel: is the calibration present and well-formed (the row may not exist without an open trade). */
/** Status-only: the selected «معاملات باز» table shows the observed empty state (no open rows). */
export function openTradesEmpty(doc: Document): boolean | null {
  const tables = openTradesTables(doc).filter((t) => t.selected !== false && !(t.selected === null && t.otherSelected));
  if (tables.length !== 1) return null;
  const t = tables[0] as OpenTradesTable;
  return dataRows(t.table).length === 0 && hasEmptyState(t.table);
}

export function tradeCloseCalibrationStatus(cal: TradeCloseCalibration | undefined | null): TradeCloseStatus {
  return cal && isTradeCloseCalibration(cal) ? "OK" : "NOT_CALIBRATED";
}

// ───────────────────────────── 1.3 TRADE COPIER: read-only row facts ─────────────────────────────

/** One «معاملات باز» row as shown (read-only facts; never an Element). */
export interface OpenTradeRowRead {
  readonly side: Side;
  readonly volume: number;
  readonly price: number | null;
  readonly timeText: string;
  readonly tp: number | null;
  readonly sl: number | null;
}

export interface OpenTradesRead {
  readonly readable: boolean;
  readonly problemFa: string | null;
  readonly rows: readonly OpenTradeRowRead[];
}

const DASH = /^[-–—_]*$/;

/** «حد سود»/«حد ضرر» cell: "-" (or empty) ⇒ null (not set); a number ⇒ that number; anything else ⇒ undefined (unreadable). */
function optNumber(cell: Element | undefined): number | null | undefined {
  const t = norm(cell?.textContent);
  if (DASH.test(t)) return null;
  const p = parseDisplayedNumber(t);
  return p.ok ? p.value : undefined;
}

/**
 * Reads every row of the selected «معاملات باز» table (copier leader + follower bookkeeping). Read-only:
 * returns facts, never elements. Unreadable (tab not shown, header missing, a cell that does not parse) ⇒
 * readable=false with the reason — callers must not guess.
 */
export function readOpenTradeRows(doc: Document): OpenTradesRead {
  const no = (problemFa: string): OpenTradesRead => ({ readable: false, problemFa, rows: [] });
  const tables = openTradesTables(doc).filter((t) => t.selected !== false && !(t.selected === null && t.otherSelected));
  if (tables.length === 0) return no("جدول «معاملات باز» نمایش داده نمی‌شود (زبانهٔ «معاملات باز» را باز نگه دارید)");
  if (tables.length > 1) return no("بیش از یک جدول «معاملات باز»");
  const t = tables[0] as OpenTradesTable;
  const header = headerTexts(t.table);
  const idx = (h: string) => header.indexOf(h);
  for (const h of ["نوع", "مقدار", "قیمت", "زمان", "حد سود", "حد ضرر"]) if (idx(h) < 0) return no(`ستون «${h}» در سرستون نیست`);
  const rows: OpenTradeRowRead[] = [];
  for (const r of dataRows(t.table)) {
    const cs = cells(r);
    const f = rowFacts(r, header);
    if (f.side === null || f.volume === null) return no("نوع یا مقدار یک ردیف خوانده نشد");
    const pr = parseDisplayedNumber(cs[idx("قیمت")]?.textContent ?? null);
    const tp = optNumber(cs[idx("حد سود")]);
    const sl = optNumber(cs[idx("حد ضرر")]);
    if (tp === undefined || sl === undefined) return no("حد سود/ضرر یک ردیف قابل خواندن نیست");
    rows.push({ side: f.side, volume: f.volume, price: pr.ok ? pr.value : null, timeText: norm(cs[idx("زمان")]?.textContent).slice(0, 40), tp, sl });
  }
  return { readable: true, problemFa: null, rows };
}
