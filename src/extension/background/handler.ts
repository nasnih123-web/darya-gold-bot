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
  let dbPromise: Promise<HistoryDb> | null = null;
  const db = () => (dbPromise ??= deps.openDb().catch((e: unknown) => {
    dbPromise = null;
    throw e;
  }));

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
      }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };
}
