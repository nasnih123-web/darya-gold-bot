/** Messages between content script and service worker. Read-only operations only. */
import type { MazanehSample } from "../core/market-data/types";
import type { OunceSnapshot } from "../core/market-data/ounce";
import type { EventRecord } from "../storage/history-db";

export type Request =
  | { readonly type: "GET_OUNCE" }
  | { readonly type: "RECORD_MAZANEH"; readonly sample: MazanehSample }
  | { readonly type: "RECORD_EVENT"; readonly event: EventRecord }
  | { readonly type: "GET_STATS" };

export interface StatsResponse {
  readonly mazanehRows: number;
  readonly ounceRows: number;
  readonly eventRows: number;
}

export type Response =
  | { readonly ok: true; readonly ounce: OunceSnapshot }
  | { readonly ok: true; readonly stats: StatsResponse }
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export function isRequest(x: unknown): x is Request {
  if (typeof x !== "object" || x === null) return false;
  const t = (x as { type?: unknown }).type;
  return t === "GET_OUNCE" || t === "RECORD_MAZANEH" || t === "RECORD_EVENT" || t === "GET_STATS";
}
