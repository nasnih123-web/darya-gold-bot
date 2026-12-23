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
 */
import type { MazanehSample, OunceQuote } from "../core/market-data/types";

export const DB_NAME = "darya-gold-bot";
export const DB_VERSION = 2;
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

export type StoreName = "mazaneh" | "ounce" | "events";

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
  async addEvent(e: EventRecord): Promise<void> {
    await this.add("events", e);
  }

  /** Deletes rows older than maxAgeMs from every store. Returns the number deleted. */
  async prune(): Promise<number> {
    const cutoff = this.now() - this.maxAgeMs;
    let deleted = 0;
    for (const store of ["mazaneh", "ounce", "events"] as const) {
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
