/** Messages between content script and service worker. Read-only / logging / analysis only — no trading message exists. */
import type { MazanehSample } from "../core/market-data/types";
import type { OunceSnapshot } from "../core/market-data/ounce";
import type { EventRecord } from "../storage/history-db";
import type { AccountInputs, LiveAnalysis } from "../core/analysis/live";

export type Request =
  | { readonly type: "GET_OUNCE" }
  | { readonly type: "RECORD_MAZANEH"; readonly sample: MazanehSample }
  | { readonly type: "RECORD_EVENT"; readonly event: EventRecord }
  | { readonly type: "GET_STATS" }
  | { readonly type: "GET_CHART"; readonly windowMs: number }
  | { readonly type: "GET_ANALYSIS"; readonly account: AccountInputs };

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
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export function isRequest(x: unknown): x is Request {
  if (typeof x !== "object" || x === null) return false;
  const t = (x as { type?: unknown }).type;
  return t === "GET_OUNCE" || t === "RECORD_MAZANEH" || t === "RECORD_EVENT" || t === "GET_STATS" || t === "GET_CHART" || t === "GET_ANALYSIS";
}
