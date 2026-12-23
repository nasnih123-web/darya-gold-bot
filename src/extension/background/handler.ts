/**
 * Service-worker message handling, independent of chrome.* so it is unit-testable.
 * All state lives in storage (chrome.storage.local / IndexedDB); nothing essential is kept only
 * in memory, so a service-worker restart loses nothing (spec §3).
 */
import { EMPTY_OUNCE_STATE, OunceFetcher, type FetchJson, type OunceFetchState, type OunceStateStore } from "../../core/market-data/ounce";
import { isAllowedUrl } from "../content/url-guard";
import { isRequest, type Response } from "../messages";
import { KEYS, TypedStore } from "../../storage/kv";
import type { HistoryDb } from "../../storage/history-db";
import { buildDaryaSeries, buildOunceSeries } from "../../core/market-data/align";
import { chartPoints, liveAnalysis, type LiveAnalysis } from "../../core/analysis/live";
import type { MazanehSample, OunceQuote } from "../../core/market-data/types";
import { IdbExecRepo, isExecDoc } from "../../storage/exec-repo";
import { isTradeRecord } from "../../core/execution/trade-record";

const ANALYSIS_WINDOW_MS = 24 * 3600_000;
const ANALYSIS_CACHE_MS = 60_000;
const MAX_CHART_WINDOW_MS = 24 * 3600_000;

function isOunceState(x: unknown): x is OunceFetchState {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return typeof o["consecutiveErrors"] === "number" && "lastQuote" in o && "lastRequestAtUtcMs" in o;
}

export class KvOunceStateStore implements OunceStateStore {
  constructor(private readonly kv: TypedStore) {}
  async load(): Promise<OunceFetchState> {
    return (await this.kv.read(KEYS.ounceFetch, isOunceState)) ?? EMPTY_OUNCE_STATE;
  }
  async save(state: OunceFetchState): Promise<void> {
    await this.kv.write(KEYS.ounceFetch, state);
  }
}

export interface HandlerDeps {
  readonly kv: TypedStore;
  readonly fetchJson: FetchJson;
  readonly openDb: () => Promise<HistoryDb>;
  readonly now?: () => number;
}

export function createHandler(deps: HandlerDeps) {
  const fetcher = new OunceFetcher(deps.fetchJson, new KvOunceStateStore(deps.kv), deps.now ?? Date.now);
  const now = deps.now ?? Date.now;
  let dbPromise: Promise<HistoryDb> | null = null;
  // Derived (recomputable) cache only; losing it on a service-worker restart loses nothing.
  let analysisCache: { at: number; key: string; value: LiveAnalysis } | null = null;
  const db = () => (dbPromise ??= deps.openDb().catch((e: unknown) => {
    dbPromise = null;
    throw e;
  }));
  const exec = new IdbExecRepo(db);

  return async function handle(msg: unknown, senderUrl: string | undefined): Promise<Response> {
    if (!isRequest(msg)) return { ok: false, error: "unknown message" };
    // Only the exact demo mazaneh page may talk to the service worker.
    if (!senderUrl || !isAllowedUrl(senderUrl)) return { ok: false, error: "sender URL not allowed" };
    try {
      switch (msg.type) {
        case "GET_OUNCE": {
          const snap = await fetcher.get();
          if (snap.newObservation && snap.quote) await (await db()).addOunce(snap.quote);
          return { ok: true, ounce: snap };
        }
        case "RECORD_MAZANEH":
          await (await db()).addMazaneh(msg.sample);
          return { ok: true };
        case "RECORD_EVENT":
          await (await db()).addEvent(msg.event);
          return { ok: true };
        case "GET_STATS": {
          const d = await db();
          return { ok: true, stats: { mazanehRows: await d.count("mazaneh"), ounceRows: await d.count("ounce"), eventRows: await d.count("events") } };
        }
        case "GET_CHART": {
          const d = await db();
          const toT = now();
          const fromT = toT - Math.min(MAX_CHART_WINDOW_MS, Math.max(60_000, msg.windowMs));
          const ounce = await d.range<OunceQuote>("ounce", fromT - 120_000, toT);
          const maz = await d.range<MazanehSample>("mazaneh", fromT - 600_000, toT);
          return { ok: true, chart: { xau: chartPoints(buildOunceSeries(ounce).series, fromT), darya: chartPoints(buildDaryaSeries(maz).series, fromT), fromT, toT } };
        }
        case "GET_ANALYSIS": {
          const t = now();
          const key = JSON.stringify(msg.account);
          if (analysisCache && analysisCache.key === key && t - analysisCache.at < ANALYSIS_CACHE_MS) return { ok: true, analysis: analysisCache.value };
          const d = await db();
          const ounce = await d.range<OunceQuote>("ounce", t - ANALYSIS_WINDOW_MS, t);
          const maz = await d.range<MazanehSample>("mazaneh", t - ANALYSIS_WINDOW_MS, t);
          const value = liveAnalysis({ ounce, mazaneh: maz }, msg.account, t);
          analysisCache = { at: t, key, value };
          return { ok: true, analysis: value };
        }
        case "EXEC_LOAD":
          return { ok: true, exec: await exec.load() };
        case "EXEC_SAVE":
          if (!isExecDoc(msg.doc)) return { ok: false, error: "invalid exec document" };
          return { ok: true, cas: await exec.save(msg.doc) };
        case "TRADE_PUT":
          if (!isTradeRecord(msg.trade)) return { ok: false, error: "invalid trade record" };
          await exec.putTrade(msg.trade);
          return { ok: true };
        case "TRADES_LIST":
          return { ok: true, trades: await exec.listTrades() };
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
}
