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
import { chartPoints, liveAnalysis } from "../../core/analysis/live";
import { DEFAULT_LAG_CONFIG, estimateLag, type LagEstimate } from "../../core/latency/lag";
import type { MazanehSample, OunceQuote } from "../../core/market-data/types";
import { IdbExecRepo, isExecDoc } from "../../storage/exec-repo";
import { isTradeRecord } from "../../core/execution/trade-record";
import type { FeedHub } from "./feeds";
import { classifyFreshness as freshnessOf } from "../../core/market-data/ounce";

const ANALYSIS_WINDOW_MS = 24 * 3600_000;
/** 1.2: newest rows only (a 1 s source fills 24 h with 86 400 rows; bootstrap cost must stay bounded). */
export const ANALYSIS_MAX_OUNCE_ROWS = 20_000;
export const ANALYSIS_MAX_SITE_ROWS = 20_000;
/**
 * 1.1: the DECISION is never cached (1.0 cached the whole analysis for 60 s). Only the lag CALIBRATION
 * (bootstrap, expensive) is reused, for at most this long and only while no new XAU/mazaneh row arrived
 * that changes its row counts by more than `CALIBRATION_MAX_NEW_ROWS`. Its time is reported as
 * `lag.calibratedAtUtcMs` (spec §5.3 "زمان کالیبراسیون").
 */
export const CALIBRATION_MAX_AGE_MS = 5 * 60_000;
export const CALIBRATION_MAX_NEW_ROWS = 50;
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
  /** Real-time feeds (absent in old tests ⇒ legacy 30 s HTTP source only). */
  readonly feeds?: FeedHub;
  /** 1.2: this extension's own origin (chrome-extension://<id>/); its pages (popup) may read status. */
  readonly extensionOrigin?: string;
}

/** 1.2: read-only requests the extension's own pages (popup) may make. Nothing that writes or trades. */
export const EXTENSION_PAGE_REQUESTS: ReadonlySet<string> = new Set(["GET_FEEDS"]);

export function createHandler(deps: HandlerDeps) {
  const fetcher = new OunceFetcher(deps.fetchJson, new KvOunceStateStore(deps.kv), deps.now ?? Date.now);
  const now = deps.now ?? Date.now;
  let dbPromise: Promise<HistoryDb> | null = null;
  // Derived (recomputable) calibration cache only; losing it on a service-worker restart loses nothing.
  let calib: { at: number; ounceRows: number; mazRows: number; lag: LagEstimate } | null = null;
  const db = () => (dbPromise ??= deps.openDb().catch((e: unknown) => {
    dbPromise = null;
    throw e;
  }));
  const exec = new IdbExecRepo(db);

  return async function handle(msg: unknown, senderUrl: string | undefined): Promise<Response> {
    if (!isRequest(msg)) return { ok: false, error: "unknown message" };
    // Only the exact demo mazaneh page may talk to the service worker; the extension's own pages
    // (popup) may make the read-only requests listed in EXTENSION_PAGE_REQUESTS.
    const fromExtensionPage = !!senderUrl && !!deps.extensionOrigin && senderUrl.startsWith(deps.extensionOrigin);
    if (!(fromExtensionPage && EXTENSION_PAGE_REQUESTS.has(msg.type)) && (!senderUrl || !isAllowedUrl(senderUrl))) return { ok: false, error: "sender URL not allowed" };
    try {
      switch (msg.type) {
        case "GET_OUNCE": {
          // A LIVE, quality-verified real-time feed takes precedence; otherwise the legacy 30 s HTTP
          // source (labelled as such, never operational for automatic trading).
          if (deps.feeds) {
            await deps.feeds.ensure();
            const fs = deps.feeds.status().xau;
            const e = fs.latest;
            if (fs.liveLabel && e) {
              const quote: OunceQuote = { sourceId: e.sourceId, sourceName: e.sourceId, price: e.price, kind: e.bid !== null && e.ask !== null ? "MID" : "DISPLAYED_INDICATIVE", bid: e.bid, ask: e.ask, updatedAtUtcMs: e.publishedAtUtcMs, receivedAtUtcMs: e.receivedAtUtcMs };
              return { ok: true, ounce: { quote, freshness: freshnessOf(quote, now(), { freshMs: 5000, staleMs: 15_000, futureToleranceMs: 2000, minRequestIntervalMs: 0, errorBackoffBaseMs: 0, errorBackoffMaxMs: 0 }), fromCache: false, newObservation: false, lastError: null, backoffUntilUtcMs: null } };
            }
          }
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
          const d = await db();
          const allOunce = await d.rangeLatest<OunceQuote>("ounce", t - ANALYSIS_WINDOW_MS, t, ANALYSIS_MAX_OUNCE_ROWS);
          // One source at a time: the analysis uses only rows of the newest row's source (never a mix).
          const src = allOunce.length ? (allOunce[allOunce.length - 1] as OunceQuote).sourceId : null;
          const ounce = src === null ? allOunce : allOunce.filter((q) => q.sourceId === src);
          const maz = await d.rangeLatest<MazanehSample>("mazaneh", t - ANALYSIS_WINDOW_MS, t, ANALYSIS_MAX_SITE_ROWS);
          const reuse = calib !== null && t - calib.at < CALIBRATION_MAX_AGE_MS && t >= calib.at && Math.abs(ounce.length - calib.ounceRows) + Math.abs(maz.length - calib.mazRows) <= CALIBRATION_MAX_NEW_ROWS;
          if (!reuse) {
            const lagCfg = { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 100 };
            calib = { at: t, ounceRows: ounce.length, mazRows: maz.length, lag: estimateLag(buildOunceSeries(ounce).series, buildDaryaSeries(maz).series, t, lagCfg) };
          }
          const fs = deps.feeds?.status().xau ?? null;
          const value = liveAnalysis({ ounce, mazaneh: maz }, msg.account, t, {
            lag: (calib as { lag: LagEstimate }).lag,
            fxSeries: deps.feeds?.fxSeries() ?? [],
            modelRateType: deps.feeds?.fxConfig().modelRateType ?? null,
            // The feed gate applies only when the analysed rows come from the selected real-time source.
            feed: fs && src !== null && fs.selected === src ? { signalsAllowed: fs.signalsAllowed, blocksFa: fs.blocksFa } : null,
            ...(deps.feeds ? { sourceErrorLines: (b: number) => (deps.feeds as FeedHub).sourceErrorLines(b) } : {}),
          });
          return { ok: true, analysis: value };
        }
        case "GET_FEEDS":
          if (!deps.feeds) return { ok: false, error: "feeds not available" };
          await deps.feeds.ensure();
          return { ok: true, feeds: deps.feeds.status() };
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
