/**
 * Long-term history in IndexedDB (spec §3, §17). Runs in the extension origin (service worker),
 * never in the page origin, so the site cannot read or clear it.
 *
 * Stores:
 *  - mazaneh: observed mazaneh price changes   (key: tsUtcMs+seq)
 *  - ounce:   ounce observations (new updatedAt/price only)
 *  - events:  structured event log
 * Retention (spec §17): each store keeps at most `maxRowsPerStore` rows (oldest pruned on insert)
 * and rows older than `maxAgeMs` (default 30 days) are pruned on every 200th insert and by prune().
 * Rough size: a mazaneh row is ~150 B and an ounce row ~250 B, so 200,000 rows ≈ 30–50 MB per
 * store at most; typical use (one change every few seconds, 8 h/day) stays far below that.
 * Dedupe (schema v2): market rows carry a dedupe key `dk` under a unique index, so a retried
 * message or a repeated quote is never stored twice.
 * Schema v3 (Phase 5/6): `exec` (keyPath k) holds the execution document — machine state, open
 * position, daily ledger and risk settings — written with compare-and-swap on a revision number
 * inside ONE readwrite transaction (a stale writer, e.g. a second tab, is refused). `trades`
 * (keyPath id) holds §17 trade records; they are not age-pruned (see DEFAULT_MAX_TRADES).
 */
import type { MazanehSample, OunceQuote } from "../core/market-data/types";

export const DB_NAME = "darya-gold-bot";
export const DB_VERSION = 4;
/** Trade records are never age-pruned; only the oldest beyond this count are (≈ 2 KB each ⇒ ≤ ~40 MB). */
export const DEFAULT_MAX_TRADES = 20_000;
export const DEFAULT_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
export const DEFAULT_MAX_ROWS_PER_STORE = 200_000;

export type EventLevel = "info" | "warn" | "error";
export interface EventRecord {
  readonly tsUtcMs: number;
  readonly level: EventLevel;
  readonly code: string;
  readonly message: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

/** Same observed change stored twice (retry) shares this key. */
export const mazanehKey = (s: MazanehSample): string => `${s.tsUtcMs}|${s.price}`;
/** A quote is a duplicate when publication time and price repeat (receive time does not matter). */
export const ounceKey = (q: OunceQuote): string => (q.updatedAtUtcMs === null ? `null|${q.receivedAtUtcMs}|${q.price}` : `${q.updatedAtUtcMs}|${q.price}`);

export type StoreName = "mazaneh" | "ounce" | "events" | "trades" | "siteSamples" | "paper";

/** 1.2: one observed price of a generic (owner-calibrated) site. */
export interface SiteSample {
  readonly siteId: string;
  readonly tsUtcMs: number;
  readonly price: number;
  readonly selector: string;
  readonly seq: number;
}
export const siteSampleKey = (s: SiteSample): string => `${s.siteId}|${s.tsUtcMs}|${s.price}`;

export type CasResult = { readonly ok: true; readonly rev: number } | { readonly ok: false; readonly storedRev: number | null; readonly reason: "REVISION_CONFLICT" | "BAD_REVISION" };

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export class HistoryDb {
  private inserts = 0;

  private constructor(
    private readonly db: IDBDatabase,
    private readonly maxRows: number,
    private readonly maxAgeMs: number,
    private readonly now: () => number,
  ) {}

  static async open(
    factory: IDBFactory = indexedDB,
    maxRows = DEFAULT_MAX_ROWS_PER_STORE,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    now: () => number = Date.now,
  ): Promise<HistoryDb> {
    const open = factory.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      // Additive upgrades only: existing stores and data are never dropped on update.
      if (!db.objectStoreNames.contains("mazaneh")) db.createObjectStore("mazaneh", { autoIncrement: true }).createIndex("ts", "tsUtcMs");
      if (!db.objectStoreNames.contains("ounce")) db.createObjectStore("ounce", { autoIncrement: true }).createIndex("ts", "receivedAtUtcMs");
      if (!db.objectStoreNames.contains("events")) db.createObjectStore("events", { autoIncrement: true }).createIndex("ts", "tsUtcMs");
      // v2: unique dedupe-key index on market stores (rows from v1 have no dk and are not indexed).
      // v3: execution document + trade records.
      if (!db.objectStoreNames.contains("exec")) db.createObjectStore("exec", { keyPath: "k" });
      if (!db.objectStoreNames.contains("trades")) db.createObjectStore("trades", { keyPath: "id" }).createIndex("ts", "createdAtUtcMs");
      // v4 (1.2): generic-site price samples and paper (dry-run) trades.
      if (!db.objectStoreNames.contains("siteSamples")) {
        const ss = db.createObjectStore("siteSamples", { autoIncrement: true });
        ss.createIndex("ts", "tsUtcMs");
        ss.createIndex("site_ts", ["siteId", "tsUtcMs"]);
        ss.createIndex("dk", "dk", { unique: true });
      }
      if (!db.objectStoreNames.contains("paper")) {
        const pp = db.createObjectStore("paper", { keyPath: "id" });
        pp.createIndex("ts", "openedAtUtcMs");
      }
      const tx = open.transaction;
      if (tx) {
        for (const name of ["mazaneh", "ounce"] as const) {
          const os = tx.objectStore(name);
          if (!os.indexNames.contains("dk")) os.createIndex("dk", "dk", { unique: true });
        }
      }
    };
    const db = await req(open);
    return new HistoryDb(db, maxRows, maxAgeMs, now);
  }

  close(): void {
    this.db.close();
  }

  /** Returns false when the row was a duplicate (same dedupe key) and was not stored. */
  private async add(store: StoreName, row: unknown): Promise<boolean> {
    const tx = this.db.transaction(store, "readwrite");
    const os = tx.objectStore(store);
    let duplicate = false;
    const put = os.add(row);
    put.onerror = (ev) => {
      if (put.error?.name === "ConstraintError") {
        duplicate = true;
        ev.preventDefault(); // keep the transaction alive
        ev.stopPropagation();
      }
    };
    const count = await req(os.count());
    if (count > this.maxRows) {
      let toDelete = count - this.maxRows;
      const cur = os.openCursor();
      await new Promise<void>((resolve, reject) => {
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c || toDelete <= 0) return resolve();
          c.delete();
          toDelete -= 1;
          c.continue();
        };
        cur.onerror = () => reject(cur.error ?? new Error("cursor failed"));
      });
    }
    await txDone(tx);
    this.inserts += 1;
    if (this.inserts % 200 === 0) await this.prune();
    return !duplicate;
  }

  addMazaneh(s: MazanehSample): Promise<boolean> {
    return this.add("mazaneh", { ...s, dk: mazanehKey(s) });
  }
  addOunce(q: OunceQuote): Promise<boolean> {
    return this.add("ounce", { ...q, dk: ounceKey(q) });
  }
  addSiteSample(s: SiteSample): Promise<boolean> {
    return this.add("siteSamples", { ...s, dk: siteSampleKey(s) });
  }
  /** Newest `limit` samples of one site with tsUtcMs in [fromT, toT], oldest first. */
  async siteRangeLatest(siteId: string, fromT: number, toT: number, limit: number): Promise<SiteSample[]> {
    const tx = this.db.transaction("siteSamples", "readonly");
    const cur = tx.objectStore("siteSamples").index("site_ts").openCursor(IDBKeyRange.bound([siteId, fromT], [siteId, toT]), "prev");
    const out: SiteSample[] = [];
    await new Promise<void>((resolve, reject) => {
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c || out.length >= limit) return resolve();
        out.push(c.value as SiteSample);
        c.continue();
      };
      cur.onerror = () => reject(cur.error ?? new Error("cursor failed"));
    });
    return out.reverse();
  }
  /** Inserts or replaces one paper trade (keyPath id). */
  async paperPut(rec: { readonly id: string; readonly openedAtUtcMs: number }): Promise<void> {
    const tx = this.db.transaction("paper", "readwrite");
    tx.objectStore("paper").put(rec);
    await txDone(tx);
  }

  async addEvent(e: EventRecord): Promise<void> {
    await this.add("events", e);
  }

  /** Reads the execution document stored under `k` (null if none). */
  async execGet<T>(k: string): Promise<T | null> {
    const tx = this.db.transaction("exec", "readonly");
    const row = (await req(tx.objectStore("exec").get(k))) as { k: string; rev: number; doc: T } | undefined;
    return row ? row.doc : null;
  }

  /**
   * Compare-and-swap write: succeeds only if the stored revision is exactly `rev − 1` (or there
   * is no row and rev = 1). Read and write happen in one readwrite transaction.
   */
  async execCas<T>(k: string, rev: number, doc: T): Promise<CasResult> {
    if (!Number.isInteger(rev) || rev < 1) return { ok: false, storedRev: null, reason: "BAD_REVISION" };
    const tx = this.db.transaction("exec", "readwrite");
    const os = tx.objectStore("exec");
    const cur = (await req(os.get(k))) as { rev: number } | undefined;
    const storedRev = cur ? cur.rev : null;
    if ((storedRev === null && rev !== 1) || (storedRev !== null && storedRev !== rev - 1)) {
      tx.abort();
      await txDone(tx).catch(() => undefined);
      return { ok: false, storedRev, reason: "REVISION_CONFLICT" };
    }
    os.put({ k, rev, doc });
    await txDone(tx);
    return { ok: true, rev };
  }

  /** Inserts or updates one trade record (by id); prunes the oldest beyond maxTrades. */
  async tradePut(rec: { readonly id: string; readonly createdAtUtcMs: number }, maxTrades = DEFAULT_MAX_TRADES): Promise<void> {
    const tx = this.db.transaction("trades", "readwrite");
    const os = tx.objectStore("trades");
    os.put(rec);
    const count = await req(os.count());
    if (count > maxTrades) {
      let toDelete = count - maxTrades;
      const cur = os.index("ts").openCursor();
      await new Promise<void>((resolve, reject) => {
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c || toDelete <= 0) return resolve();
          c.delete();
          toDelete -= 1;
          c.continue();
        };
        cur.onerror = () => reject(cur.error ?? new Error("cursor failed"));
      });
    }
    await txDone(tx);
  }

  /** Deletes rows older than maxAgeMs from every store. Returns the number deleted. */
  async prune(): Promise<number> {
    const cutoff = this.now() - this.maxAgeMs;
    let deleted = 0;
    for (const store of ["mazaneh", "ounce", "events", "siteSamples"] as const) {
      const tx = this.db.transaction(store, "readwrite");
      const cur = tx.objectStore(store).index("ts").openCursor(IDBKeyRange.upperBound(cutoff, true));
      await new Promise<void>((resolve, reject) => {
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) return resolve();
          c.delete();
          deleted += 1;
          c.continue();
        };
        cur.onerror = () => reject(cur.error ?? new Error("cursor failed"));
      });
      await txDone(tx);
    }
    return deleted;
  }

  /** Rows whose time index lies in [fromT, toT], oldest first, at most `limit`. */
  async range<T>(store: StoreName, fromT: number, toT: number, limit = 50_000): Promise<T[]> {
    const tx = this.db.transaction(store, "readonly");
    return (await req(tx.objectStore(store).index("ts").getAll(IDBKeyRange.bound(fromT, toT), limit))) as T[];
  }

  /** 1.2: the NEWEST `limit` rows whose time index lies in [fromT, toT], returned oldest first. */
  async rangeLatest<T>(store: StoreName, fromT: number, toT: number, limit: number): Promise<T[]> {
    const tx = this.db.transaction(store, "readonly");
    const cur = tx.objectStore(store).index("ts").openCursor(IDBKeyRange.bound(fromT, toT), "prev");
    const out: T[] = [];
    await new Promise<void>((resolve, reject) => {
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c || out.length >= limit) return resolve();
        out.push(c.value as T);
        c.continue();
      };
      cur.onerror = () => reject(cur.error ?? new Error("cursor failed"));
    });
    return out.reverse();
  }

  async all<T>(store: StoreName): Promise<T[]> {
    const tx = this.db.transaction(store, "readonly");
    return (await req(tx.objectStore(store).getAll())) as T[];
  }

  async count(store: StoreName): Promise<number> {
    const tx = this.db.transaction(store, "readonly");
    return req(tx.objectStore(store).count());
  }

  async latest<T>(store: StoreName, n: number): Promise<T[]> {
    const tx = this.db.transaction(store, "readonly");
    const os = tx.objectStore(store);
    const out: T[] = [];
    const cur = os.openCursor(null, "prev");
    await new Promise<void>((resolve, reject) => {
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c || out.length >= n) return resolve();
        out.push(c.value as T);
        c.continue();
      };
      cur.onerror = () => reject(cur.error ?? new Error("cursor failed"));
    });
    return out;
  }
}
