// Execution document + trade persistence in IndexedDB (fake-indexeddb). FIXTURE values only.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { DB_NAME, HistoryDb } from "../storage/history-db";
import { EXEC_KEY, IdbExecRepo, MemoryExecRepo, MemoryExecStore, MessageExecRepo, initialExecDoc, isExecDoc, type ExecDoc } from "../storage/exec-repo";
import { createHandler } from "../extension/background/handler";
import { MemoryBackend, TypedStore } from "../storage/kv";
import { reserveDemoExecution, rollover } from "../core/risk/daily";
import type { TradeRecord } from "../core/execution/trade-record";
import type { Request } from "../extension/messages";

const ALLOWED = "https://daryagold.com/market/demo/mazaneh";
const T0 = Date.UTC(2026, 11, 23, 8, 0, 0);

const docAt = (rev: number, patch: Partial<ExecDoc> = {}): ExecDoc => ({ ...initialExecDoc(), rev, savedAtUtcMs: T0, ...patch });
const trade = (id: string, t: number): TradeRecord =>
  ({
    provenance: "FIXTURE_TEST_DATA",
    id,
    createdAtUtcMs: t,
    createdAtIso: "",
    side: "BUY",
    volume: 1,
    pageConfirmation: "NOT_OPENED",
  }) as unknown as TradeRecord;

function handlerOn(factory: IDBFactory) {
  return createHandler({ kv: new TypedStore(new MemoryBackend()), fetchJson: async () => ({ status: 500, json: null }), openDb: () => HistoryDb.open(factory), now: () => T0 });
}

describe("exec document CAS (IndexedDB)", () => {
  it("first write must be rev 1, then strictly rev+1; stale writer refused", async () => {
    const db = await HistoryDb.open(new IDBFactory());
    expect(await db.execCas(EXEC_KEY, 2, docAt(2))).toMatchObject({ ok: false, reason: "REVISION_CONFLICT", storedRev: null });
    expect(await db.execCas(EXEC_KEY, 1, docAt(1))).toEqual({ ok: true, rev: 1 });
    expect(await db.execCas(EXEC_KEY, 2, docAt(2))).toEqual({ ok: true, rev: 2 });
    // a second tab that loaded rev 1 tries to write rev 2 again
    expect(await db.execCas(EXEC_KEY, 2, docAt(2))).toMatchObject({ ok: false, storedRev: 2 });
    expect(await db.execCas(EXEC_KEY, 0, docAt(0))).toMatchObject({ ok: false, reason: "BAD_REVISION" });
    expect((await db.execGet<ExecDoc>(EXEC_KEY))?.rev).toBe(2);
    db.close();
  });

  it("ledger, settings and machine survive close/reopen (browser / service-worker restart)", async () => {
    const factory = new IDBFactory();
    const r1 = new IdbExecRepo(() => HistoryDb.open(factory));
    const ledger = reserveDemoExecution(rollover(initialExecDoc().ledger, T0, "Asia/Tehran"));
    const settings = { ...initialExecDoc().settings, profileId: "CONSERVATIVE" as const, dailyTradeCap: 3 };
    expect((await r1.save(docAt(1, { ledger, settings, machine: { ...initialExecDoc().machine, emergencyStop: true } }))).ok).toBe(true);
    const r2 = new IdbExecRepo(() => HistoryDb.open(factory));
    const back = await r2.load();
    expect(back?.ledger.demoExecutions).toBe(1);
    expect(back?.ledger.tradingDay).toBe("2026-12-23");
    expect(back?.settings.profileId).toBe("CONSERVATIVE");
    expect(back?.machine.emergencyStop).toBe(true);
  });

  it("upgrade from v2 keeps market data and adds exec/trades stores", async () => {
    const factory = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const o = factory.open(DB_NAME, 2);
      o.onupgradeneeded = () => {
        const db = o.result;
        db.createObjectStore("mazaneh", { autoIncrement: true }).createIndex("ts", "tsUtcMs");
        db.createObjectStore("ounce", { autoIncrement: true }).createIndex("ts", "receivedAtUtcMs");
        db.createObjectStore("events", { autoIncrement: true }).createIndex("ts", "tsUtcMs");
        o.transaction!.objectStore("mazaneh").add({ tsUtcMs: 1, price: 52_000 });
      };
      o.onsuccess = () => {
        o.result.close();
        resolve();
      };
      o.onerror = () => reject(o.error);
    });
    const db = await HistoryDb.open(factory);
    expect(await db.count("mazaneh")).toBe(1);
    expect(await db.count("trades")).toBe(0);
    expect((await db.execCas(EXEC_KEY, 1, docAt(1))).ok).toBe(true);
    db.close();
  });

  it("trades: upsert by id, ordered, pruned only beyond the count cap (never by age)", async () => {
    const db = await HistoryDb.open(new IDBFactory(), 200_000, 1, () => T0 + 10 * 86_400_000);
    await db.tradePut(trade("a", 1), 2);
    await db.tradePut(trade("b", 2), 2);
    await db.tradePut({ ...trade("a", 1), volume: 2 } as TradeRecord, 2);
    expect((await db.all<TradeRecord>("trades")).map((t) => [t.id, t.volume])).toEqual([["a", 2], ["b", 1]]);
    await db.prune();
    expect(await db.count("trades")).toBe(2);
    await db.tradePut(trade("c", 3), 2);
    expect((await db.all<TradeRecord>("trades")).map((t) => t.id)).toEqual(["b", "c"]);
    db.close();
  });
});

describe("service-worker EXEC_* messages", () => {
  it("round trip through the handler and survive a new handler (SW restart)", async () => {
    const factory = new IDBFactory();
    const h1 = handlerOn(factory);
    const repo1 = new MessageExecRepo((r: Request) => h1(r, ALLOWED));
    expect(await repo1.load()).toBeNull();
    expect(await repo1.save(docAt(1))).toEqual({ ok: true, rev: 1 });
    await repo1.putTrade({ ...trade("t1", T0), provenance: "FIXTURE_TEST_DATA" });
    const h2 = handlerOn(factory);
    const repo2 = new MessageExecRepo((r: Request) => h2(r, ALLOWED));
    expect((await repo2.load())?.rev).toBe(1);
    expect((await repo2.listTrades()).map((t) => t.id)).toEqual(["t1"]);
    expect(await repo2.save(docAt(1))).toMatchObject({ ok: false, reason: "REVISION_CONFLICT" });
  });

  it("refuses other senders and invalid documents/records", async () => {
    const h = handlerOn(new IDBFactory());
    expect(await h({ type: "EXEC_LOAD" }, "https://daryagold.com/market/mazaneh")).toEqual({ ok: false, error: "sender URL not allowed" });
    expect(await h({ type: "EXEC_SAVE", doc: { rev: 1 } as unknown as ExecDoc }, ALLOWED)).toEqual({ ok: false, error: "invalid exec document" });
    expect(await h({ type: "TRADE_PUT", trade: { id: "" } as unknown as TradeRecord }, ALLOWED)).toEqual({ ok: false, error: "invalid trade record" });
    const bad = { ...docAt(1), settings: { ...docAt(1).settings, dailyTradeCap: -5 } };
    expect(isExecDoc(bad)).toBe(false);
  });

  it("MessageExecRepo throws on a failed response (caller must treat it as STORAGE_ERROR)", async () => {
    const repo = new MessageExecRepo(async () => ({ ok: false, error: "boom" }));
    await expect(repo.load()).rejects.toThrow(/boom/);
    await expect(repo.save(docAt(1))).rejects.toThrow();
  });

  it("MemoryExecRepo behaves like the IDB repo (used by engine unit tests)", async () => {
    const store = new MemoryExecStore();
    const a = new MemoryExecRepo(store);
    expect((await a.save(docAt(1))).ok).toBe(true);
    expect((await new MemoryExecRepo(store).save(docAt(1))).ok).toBe(false);
    store.failWrites = true;
    await expect(a.save(docAt(2))).rejects.toThrow();
  });
});

describe("1.0 settings upgrade (update without losing settings)", () => {
  it("a 0.6 document without the 1.0 keys loads with safe defaults and keeps every existing setting", async () => {
    const { MemoryExecRepo, MemoryExecStore, initialExecDoc } = await import("../storage/exec-repo");
    const store = new MemoryExecStore();
    const base = initialExecDoc();
    const old = { ...base, rev: 3, settings: { ...base.settings, dailyTradeCap: 7, marginIsPerUnitConfirmed: true } } as Record<string, unknown>;
    const s = { ...(old["settings"] as Record<string, unknown>) };
    delete s["ownerPermissionDeclared"];
    delete s["afterClose"];
    delete s["pageTpSlMode"];
    store.doc = { rev: 3, json: JSON.stringify({ ...old, settings: s }) };
    const d = await new MemoryExecRepo(store).load();
    expect(d).not.toBeNull();
    expect(d!.rev).toBe(3);
    expect(d!.settings.dailyTradeCap).toBe(7);
    expect(d!.settings.marginIsPerUnitConfirmed).toBe(true);
    expect(d!.settings.ownerPermissionDeclared).toBe(false);
    expect(d!.settings.afterClose).toBe("DRY_RUN");
    expect(d!.settings.pageTpSlMode).toBe("OFF");
  });
  it("an invalid value for a 1.0 key is not silently replaced", async () => {
    const { upgradeExecDoc, initialExecDoc } = await import("../storage/exec-repo");
    const base = initialExecDoc();
    expect(upgradeExecDoc({ ...base, settings: { ...base.settings, afterClose: "MAYBE" } })).toBeNull();
  });
});
