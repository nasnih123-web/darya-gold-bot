/**
 * Long-term history in IndexedDB (spec §3, §17). Runs in the extension origin (service worker),
 * never in the page origin, so the site cannot read or clear it.
 *
 * Stores:
 *  - mazaneh: observed mazaneh price changes   (key: tsUtcMs+seq)
 *  - ounce:   ounce observations (new updatedAt/price only)
 *  - events:  structured event log
 * Retention: each store keeps at most `maxRowsPerStore` rows (oldest pruned).
 */
import type { MazanehSample, OunceQuote } from "../core/market-data/types";

export const DB_NAME = "darya-gold-bot";
export const DB_VERSION = 1;
export const DEFAULT_MAX_ROWS_PER_STORE = 200_000;

export type EventLevel = "info" | "warn" | "error";
export interface EventRecord {
  readonly tsUtcMs: number;
  readonly level: EventLevel;
  readonly code: string;
  readonly message: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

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
  private constructor(
    private readonly db: IDBDatabase,
    private readonly maxRows: number,
  ) {}

  static async open(factory: IDBFactory = indexedDB, maxRows = DEFAULT_MAX_ROWS_PER_STORE): Promise<HistoryDb> {
    const open = factory.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      // Additive upgrades only: existing stores and data are never dropped on update.
      if (!db.objectStoreNames.contains("mazaneh")) db.createObjectStore("mazaneh", { autoIncrement: true }).createIndex("ts", "tsUtcMs");
      if (!db.objectStoreNames.contains("ounce")) db.createObjectStore("ounce", { autoIncrement: true }).createIndex("ts", "receivedAtUtcMs");
      if (!db.objectStoreNames.contains("events")) db.createObjectStore("events", { autoIncrement: true }).createIndex("ts", "tsUtcMs");
    };
    const db = await req(open);
    return new HistoryDb(db, maxRows);
  }

  close(): void {
    this.db.close();
  }

  private async add(store: StoreName, row: unknown): Promise<void> {
    const tx = this.db.transaction(store, "readwrite");
    const os = tx.objectStore(store);
    os.add(row);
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
  }

  addMazaneh(s: MazanehSample): Promise<void> {
    return this.add("mazaneh", s);
  }
  addOunce(q: OunceQuote): Promise<void> {
    return this.add("ounce", q);
  }
  addEvent(e: EventRecord): Promise<void> {
    return this.add("events", e);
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
