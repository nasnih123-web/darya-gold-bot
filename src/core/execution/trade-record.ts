/**
 * Demo trade record with every field of spec §17, plus CSV / JSON export. Pure.
 *
 * Two PnL figures are kept strictly apart:
 *  - theoretical gross/net: from DISPLAYED prices with the round-trip spread subtracted exactly
 *    once (THEORETICAL basis, see accounting/costs.ts);
 *  - ACTUAL: PortfolioAfter − PortfolioBefore read from the page (§7.3). This is the only figure
 *    used for the daily loss cap. `actualPnlContaminated` marks any reason the portfolio delta may
 *    include something other than this trade.
 * `detectedActualCostToman` is an IMPLIED figure (theoretical gross − actual PnL), filled only when
 * both are known and the trade is not contaminated; the page shows no explicit commission.
 */
import type { PriceKind } from "../market-data/types";
import type { Side } from "../accounting/costs";
import { csvField, isoUtc } from "../export/export";

export type PageConfirmation =
  | "OPEN_AND_CLOSE_CONFIRMED" // blocked increased as expected, then returned to 0
  | "NOT_OPENED" // blocked did not increase: phantom dropped, counter restored
  | "CLOSED_EXTERNALLY" // blocked returned to 0 without our close request
  | "CLOSED_WHILE_OFFLINE" // found closed after a restart
  | "ACTUAL_PNL_UNKNOWN"; // closed (blocked 0) but portfolio unreadable

export interface TradeRecord {
  readonly provenance: "DEMO_EXECUTION" | "FIXTURE_TEST_DATA";
  readonly id: string;
  readonly createdAtUtcMs: number;
  readonly createdAtIso: string;
  readonly side: Side;
  readonly volume: number;
  readonly entryDisplayedPrice: number | null;
  readonly entryPriceKind: PriceKind;
  readonly exitDisplayedPrice: number | null;
  readonly exitPriceKind: PriceKind | null;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly totalBalanceBefore: number | null;
  readonly portfolioBefore: number | null;
  readonly totalBalanceAfter: number | null;
  readonly portfolioAfter: number | null;
  readonly blockedBefore: number | null;
  readonly blockedAfterEntry: number | null;
  readonly estimatedSpreadCostToman: number;
  readonly detectedActualCostToman: number | null;
  readonly theoreticalGrossToman: number | null;
  readonly theoreticalNetToman: number | null;
  readonly actualPnlToman: number | null;
  readonly actualPnlContaminated: boolean;
  readonly contaminationReasons: readonly string[];
  readonly takeProfitToman: number;
  readonly stopLossToman: number;
  readonly entryReason: string;
  readonly exitReason: string | null;
  readonly openedAtUtcMs: number | null;
  readonly closedAtUtcMs: number | null;
  readonly durationMs: number | null;
  readonly model: string;
  readonly strategyVersion: string;
  readonly dataQuality: readonly string[];
  readonly pageConfirmation: PageConfirmation;
  readonly pageNumbersNote: string;
}

export const TRADE_CSV_COLUMNS: readonly (keyof TradeRecord)[] = [
  "provenance",
  "id",
  "createdAtUtcMs",
  "createdAtIso",
  "side",
  "volume",
  "entryDisplayedPrice",
  "entryPriceKind",
  "exitDisplayedPrice",
  "exitPriceKind",
  "bid",
  "ask",
  "totalBalanceBefore",
  "portfolioBefore",
  "totalBalanceAfter",
  "portfolioAfter",
  "blockedBefore",
  "blockedAfterEntry",
  "estimatedSpreadCostToman",
  "detectedActualCostToman",
  "theoreticalGrossToman",
  "theoreticalNetToman",
  "actualPnlToman",
  "actualPnlContaminated",
  "contaminationReasons",
  "takeProfitToman",
  "stopLossToman",
  "entryReason",
  "exitReason",
  "openedAtUtcMs",
  "closedAtUtcMs",
  "durationMs",
  "model",
  "strategyVersion",
  "dataQuality",
  "pageConfirmation",
  "pageNumbersNote",
];

export function tradesCsv(rows: readonly TradeRecord[]): string {
  const cell = (v: unknown) => csvField(Array.isArray(v) ? v.join("|") : typeof v === "boolean" ? (v ? "true" : "false") : v);
  return [TRADE_CSV_COLUMNS.join(","), ...rows.map((r) => TRADE_CSV_COLUMNS.map((c) => cell(r[c])).join(","))].join("\r\n") + "\r\n";
}

export interface TradeExportBundle {
  readonly schema: 1;
  readonly kind: "DEMO_TRADES";
  readonly exportedAtUtcMs: number;
  readonly exportedAtIso: string;
  readonly note: string;
  readonly trades: readonly TradeRecord[];
}

export function tradesBundle(rows: readonly TradeRecord[], nowUtcMs: number): TradeExportBundle {
  return {
    schema: 1,
    kind: "DEMO_TRADES",
    exportedAtUtcMs: nowUtcMs,
    exportedAtIso: isoUtc(nowUtcMs),
    note: "معاملات دمو. سود واقعی = ارزش پرتفو پس از خروج − پیش از ورود؛ سود نظری از قیمت نمایشی است و جدا نگه داشته شده. ردیف‌های NOT_OPENED تلاش‌های تأییدنشده‌اند، نه معامله.",
    trades: rows,
  };
}

export function isTradeRecord(x: unknown): x is TradeRecord {
  if (typeof x !== "object" || x === null) return false;
  const t = x as Record<string, unknown>;
  return typeof t["id"] === "string" && t["id"].length > 0 && t["id"].length < 100 && typeof t["createdAtUtcMs"] === "number" && (t["side"] === "BUY" || t["side"] === "SELL") && typeof t["volume"] === "number" && typeof t["pageConfirmation"] === "string";
}
