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
import type { GenericSiteConfig } from "../sites/generic-adapter";
import type { DelayDecomposition } from "../core/latency/delays";
import type { GenericDecision } from "../core/strategy/generic-signal";
import type { Expectancy, PaperTrade } from "../core/strategy/paper";
import type { LagConfidence, LagFlag } from "../core/latency/lag";

/** 1.2: observation-only analysis of a generic (owner-calibrated) site. */
export interface SiteAnalysis {
  readonly siteId: string;
  readonly computedAtUtcMs: number;
  readonly dataSource: "REAL_LOGGED";
  readonly siteRows: number;
  readonly ounceRows: number;
  readonly xauSourceId: string | null;
  readonly lag: { readonly lagSec: number | null; readonly intervalSec: readonly [number, number] | null; readonly validEvents: number; readonly confidence: LagConfidence; readonly flags: readonly LagFlag[]; readonly reasonsFa: readonly string[]; readonly betaUnitsPerUsd: number | null };
  readonly delays: DelayDecomposition;
  readonly decision: GenericDecision;
  readonly paper: { readonly open: PaperTrade | null; readonly lastClosed: PaperTrade | null; readonly expectancy: Expectancy };
  readonly ounce: { readonly price: number | null; readonly liveLabel: boolean; readonly ageMs: number | null; readonly source: string | null; readonly blocksFa: readonly string[] };
}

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
  | { readonly type: "TRADES_LIST" }
  // 1.2 generic sites (content script of an owner-added site; the site is derived from the SENDER URL)
  | { readonly type: "SITE_CONFIG" }
  | { readonly type: "SITE_RECORD"; readonly sample: { readonly tsUtcMs: number; readonly price: number; readonly selector: string; readonly seq: number } }
  | { readonly type: "SITE_ANALYSIS"; readonly spread: number | null }
  // 1.2 extension pages (popup): read-only lists
  | { readonly type: "PAPER_LIST" };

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
  | { readonly ok: true; readonly site: GenericSiteConfig }
  | { readonly ok: true; readonly siteAnalysis: SiteAnalysis }
  | { readonly ok: true; readonly paper: readonly PaperTrade[] }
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
    t === "TRADES_LIST" ||
    t === "SITE_CONFIG" ||
    t === "SITE_RECORD" ||
    t === "SITE_ANALYSIS" ||
    t === "PAPER_LIST"
  );
}
