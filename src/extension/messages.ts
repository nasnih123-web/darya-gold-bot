/**
 * Messages between content script and service worker. Logging / analysis / persistence only.
 * There is NO message that asks anything to click, order or touch the site: the EXEC_* and
 * TRADE_* messages only read/write the extension's own IndexedDB execution document and records.
 */
import type { MazanehSample } from "../core/market-data/types";
import type { OunceSnapshot } from "../core/market-data/ounce";
import type { EventRecord } from "../storage/history-db";
import type { AccountInputs, LiveAnalysis } from "../core/analysis/live";
import type { ExecDoc } from "../storage/exec-repo";
import type { CasResult } from "../storage/history-db";
import type { TradeRecord } from "../core/execution/trade-record";
import type { FeedsPublicStatus } from "./background/feeds";

export type Request =
  | { readonly type: "GET_OUNCE" }
  | { readonly type: "RECORD_MAZANEH"; readonly sample: MazanehSample }
  | { readonly type: "RECORD_EVENT"; readonly event: EventRecord }
  | { readonly type: "GET_STATS" }
  | { readonly type: "GET_CHART"; readonly windowMs: number }
  | { readonly type: "GET_ANALYSIS"; readonly account: AccountInputs }
  | { readonly type: "GET_FEEDS" }
  | { readonly type: "EXEC_LOAD" }
  | { readonly type: "EXEC_SAVE"; readonly doc: ExecDoc }
  | { readonly type: "TRADE_PUT"; readonly trade: TradeRecord }
  | { readonly type: "TRADES_LIST" };

export interface ChartData {
  readonly xau: readonly (readonly [number, number])[];
  readonly darya: readonly (readonly [number, number])[];
  readonly fromT: number;
  readonly toT: number;
}

export interface StatsResponse {
  readonly mazanehRows: number;
  readonly ounceRows: number;
  readonly eventRows: number;
}

export type Response =
  | { readonly ok: true; readonly ounce: OunceSnapshot }
  | { readonly ok: true; readonly stats: StatsResponse }
  | { readonly ok: true; readonly chart: ChartData }
  | { readonly ok: true; readonly analysis: LiveAnalysis }
  | { readonly ok: true; readonly feeds: FeedsPublicStatus }
  | { readonly ok: true; readonly exec: ExecDoc | null }
  | { readonly ok: true; readonly cas: CasResult }
  | { readonly ok: true; readonly trades: readonly TradeRecord[] }
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export function isRequest(x: unknown): x is Request {
  if (typeof x !== "object" || x === null) return false;
  const t = (x as { type?: unknown }).type;
  return (
    t === "GET_OUNCE" ||
    t === "RECORD_MAZANEH" ||
    t === "RECORD_EVENT" ||
    t === "GET_STATS" ||
    t === "GET_CHART" ||
    t === "GET_ANALYSIS" ||
    t === "GET_FEEDS" ||
    t === "EXEC_LOAD" ||
    t === "EXEC_SAVE" ||
    t === "TRADE_PUT" ||
    t === "TRADES_LIST"
  );
}
