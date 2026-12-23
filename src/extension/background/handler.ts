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
import { SiteRegistry, SITES_KEYS } from "../../sites/registry";
import { isGenericSiteConfig, type GenericSiteConfig } from "../../sites/generic-adapter";
import type { SiteSample } from "../../storage/history-db";
import { decomposeDelays } from "../../core/latency/delays";
import { genericSignal } from "../../core/strategy/generic-signal";
import { expectancy, paperStep, type PaperDecision, type PaperTrade } from "../../core/strategy/paper";
import type { SiteAnalysis } from "../messages";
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
export const EXTENSION_PAGE_REQUESTS: ReadonlySet<string> = new Set(["GET_FEEDS", "PAPER_LIST"]);
/** 1.2: requests a generic (owner-added) site's content script may make — observation only. */
export const GENERIC_SITE_REQUESTS: ReadonlySet<string> = new Set(["SITE_CONFIG", "SITE_RECORD", "SITE_ANALYSIS", "GET_FEEDS"]);
export const DARYAGOLD_SITE_ID = "daryagold-demo-mazaneh";
const isSites = (x: unknown): x is GenericSiteConfig[] => Array.isArray(x) && x.every(isGenericSiteConfig);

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
  // 1.2: per-site lag calibration cache (derived, recomputable) and open paper positions (also in IndexedDB).
  const siteCalib = new Map<string, { at: number; ounceRows: number; siteRows: number; lag: LagEstimate }>();
  const paperOpen = new Map<string, PaperTrade | null>();
  const paperLastClosed = new Map<string, PaperTrade>();
  async function paperFor(siteId: string, d: PaperDecision, price: number | null, units: string, t: number): Promise<{ open: PaperTrade | null; lastClosed: PaperTrade | null; all: PaperTrade[] }> {
    const dbi = await db();
    const all = (await dbi.all<PaperTrade>("paper")).filter((x) => x.siteId === siteId);
    if (!paperOpen.has(siteId)) paperOpen.set(siteId, all.filter((x) => x.status === "OPEN").sort((a, b) => b.openedAtUtcMs - a.openedAtUtcMs)[0] ?? null);
    const step = paperStep(paperOpen.get(siteId) ?? null, d, price, siteId, units, t);
    if (step.close) {
      await dbi.paperPut(step.close);
      paperLastClosed.set(siteId, step.close);
      paperOpen.set(siteId, null);
    }
    if (step.open) {
      await dbi.paperPut(step.open);
      paperOpen.set(siteId, step.open);
    }
    const merged = all.map((x) => (step.close && x.id === step.close.id ? step.close : x)).concat(step.open ? [step.open] : []);
    return { open: paperOpen.get(siteId) ?? null, lastClosed: paperLastClosed.get(siteId) ?? merged.filter((x) => x.status === "CLOSED").sort((a, b) => (b.closedAtUtcMs ?? 0) - (a.closedAtUtcMs ?? 0))[0] ?? null, all: merged };
  }
  async function genericSiteFor(senderUrl: string | undefined): Promise<GenericSiteConfig | null> {
    if (!senderUrl) return null;
    const sites = (await deps.kv.read(SITES_KEYS.sites, isSites)) ?? [];
    const a = new SiteRegistry(sites).resolve(senderUrl);
    if (!a || a.kind !== "GENERIC_CALIBRATED") return null;
    return sites.find((x) => x.origin === a.origin) ?? null;
  }

  return async function handle(msg: unknown, senderUrl: string | undefined): Promise<Response> {
    if (!isRequest(msg)) return { ok: false, error: "unknown message" };
    // Only the exact demo mazaneh page may talk to the service worker; the extension's own pages
    // (popup) may make the read-only requests listed in EXTENSION_PAGE_REQUESTS.
    const fromExtensionPage = !!senderUrl && !!deps.extensionOrigin && senderUrl.startsWith(deps.extensionOrigin);
    // 1.2: an owner-added generic site may make only the observation requests, for ITS OWN site.
    const genericSite = !fromExtensionPage && senderUrl && !isAllowedUrl(senderUrl) && GENERIC_SITE_REQUESTS.has(msg.type) ? await genericSiteFor(senderUrl) : null;
    if (!(fromExtensionPage && EXTENSION_PAGE_REQUESTS.has(msg.type)) && !genericSite && (!senderUrl || !isAllowedUrl(senderUrl))) return { ok: false, error: "sender URL not allowed" };
    // SITE_* only ever from a registered generic site (never from DaryaGold or an extension page).
    if ((msg.type === "SITE_CONFIG" || msg.type === "SITE_RECORD" || msg.type === "SITE_ANALYSIS") && !genericSite) return { ok: false, error: "not a registered generic site" };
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
          // 1.2: paper trading on live data (dry run; predicted vs realised logged per trade).
          const lastMaz = maz.length ? (maz[maz.length - 1] as MazanehSample).price : null;
          const dec = value.decision;
          try {
            await paperFor(DARYAGOLD_SITE_ID, { direction: dec.direction, expectedNet: dec.expectedNetLines, cost: dec.costLines, horizonMs: dec.expiresAtUtcMs !== null ? Math.max(1_000, dec.expiresAtUtcMs - t) : null }, lastMaz, "واحد قیمت نمایش‌داده‌شدهٔ مظنه (خط)", t);
          } catch {
            /* paper log is best-effort; it never affects the decision */
          }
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
        case "PAPER_LIST":
          return { ok: true, paper: await (await db()).all<PaperTrade>("paper") };
        case "SITE_CONFIG":
          return { ok: true, site: genericSite as GenericSiteConfig };
        case "SITE_RECORD": {
          const g = genericSite as GenericSiteConfig;
          const sm = msg.sample;
          if (!Number.isFinite(sm.tsUtcMs) || !Number.isFinite(sm.price) || !(sm.price > 0) || typeof sm.selector !== "string") return { ok: false, error: "invalid sample" };
          const row: SiteSample = { siteId: `generic:${g.origin}`, tsUtcMs: sm.tsUtcMs, price: sm.price, selector: sm.selector.slice(0, 300), seq: sm.seq };
          await (await db()).addSiteSample(row);
          return { ok: true };
        }
        case "SITE_ANALYSIS": {
          const g = genericSite as GenericSiteConfig;
          const siteId = `generic:${g.origin}`;
          const t = now();
          const d = await db();
          const allOunce = await d.rangeLatest<OunceQuote>("ounce", t - ANALYSIS_WINDOW_MS, t, ANALYSIS_MAX_OUNCE_ROWS);
          const src = allOunce.length ? (allOunce[allOunce.length - 1] as OunceQuote).sourceId : null;
          const ounce = src === null ? allOunce : allOunce.filter((q) => q.sourceId === src);
          const rows = await d.siteRangeLatest(siteId, t - ANALYSIS_WINDOW_MS, t, ANALYSIS_MAX_SITE_ROWS);
          const xs = buildOunceSeries(ounce).series;
          const ss = buildDaryaSeries(rows.map((r) => ({ tsUtcMs: r.tsUtcMs, price: r.price, kind: "DISPLAYED_INDICATIVE" as const, selector: r.selector, seq: r.seq }))).series;
          const c = siteCalib.get(siteId);
          const reuse = c !== undefined && t - c.at < CALIBRATION_MAX_AGE_MS && t >= c.at && Math.abs(ounce.length - c.ounceRows) + Math.abs(rows.length - c.siteRows) <= CALIBRATION_MAX_NEW_ROWS;
          const lag = reuse ? c.lag : estimateLag(xs, ss, t, { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 100 });
          if (!reuse) siteCalib.set(siteId, { at: t, ounceRows: ounce.length, siteRows: rows.length, lag });
          const fs = deps.feeds?.status().xau ?? null;
          const feedOk = !!fs && src !== null && fs.selected === src && fs.signalsAllowed;
          const decision = genericSignal(xs, ss, lag, t, { roundTripCost: g.roundTripCost, spread: msg.spread, feedSignalsAllowed: feedOk });
          const p = await paperFor(siteId, { direction: decision.direction, expectedNet: decision.expectedNetUnits, cost: decision.costUnits, horizonMs: decision.horizonMs }, decision.sitePrice, "واحد قیمت سایت", t);
          const e = fs?.latest ?? null;
          const out: SiteAnalysis = {
            siteId,
            computedAtUtcMs: t,
            dataSource: "REAL_LOGGED",
            siteRows: rows.length,
            ounceRows: ounce.length,
            xauSourceId: src,
            lag: { lagSec: lag.lagMs === null ? null : lag.lagMs / 1000, intervalSec: lag.intervalMs ? [lag.intervalMs[0] / 1000, lag.intervalMs[1] / 1000] : null, validEvents: lag.validEvents, confidence: lag.confidence, flags: lag.flags, reasonsFa: lag.reasonsFa, betaUnitsPerUsd: lag.eventStudy.plateauBeta },
            delays: decomposeDelays(xs, ss, lag).decomposition,
            decision,
            paper: { open: p.open, lastClosed: p.lastClosed, expectancy: expectancy(p.all) },
            ounce: { price: e?.price ?? null, liveLabel: !!fs?.liveLabel, ageMs: fs?.ageMs ?? null, source: fs?.selected ?? null, blocksFa: fs?.blocksFa ?? [] },
          };
          return { ok: true, siteAnalysis: out };
        }
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
}
