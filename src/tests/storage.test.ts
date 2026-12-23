// Persistence / restore tests. All rows are FIXTURE data.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { HistoryDb } from "../storage/history-db";
import { KEYS, MemoryBackend, TypedStore } from "../storage/kv";
import { createHandler } from "../extension/background/handler";
import type { MazanehSample } from "../core/market-data/types";

const ALLOWED = "https://daryagold.com/market/demo/mazaneh";
const sample = (seq: number, price: number): MazanehSample => ({ tsUtcMs: 1_766_448_000_000 + seq, price, kind: "DISPLAYED_INDICATIVE", selector: "#fixture", seq });

describe("HistoryDb (IndexedDB)", () => {
  it("persists across close/reopen (browser restart)", async () => {
    const factory = new IDBFactory();
    const db1 = await HistoryDb.open(factory);
    await db1.addMazaneh(sample(1, 52737));
    await db1.addMazaneh(sample(2, 52740));
    await db1.addEvent({ tsUtcMs: 1, level: "info", code: "FIXTURE", message: "fixture" });
    db1.close();
    const db2 = await HistoryDb.open(factory);
    const rows = await db2.all<MazanehSample>("mazaneh");
    expect(rows.map((r) => r.price)).toEqual([52737, 52740]);
    expect(await db2.count("events")).toBe(1);
    db2.close();
  });

  it("enforces retention by pruning oldest rows", async () => {
    const db = await HistoryDb.open(new IDBFactory(), 3);
    for (let i = 1; i <= 5; i++) await db.addMazaneh(sample(i, 52700 + i));
    const rows = await db.all<MazanehSample>("mazaneh");
    expect(rows.map((r) => r.seq)).toEqual([3, 4, 5]);
    expect((await db.latest<MazanehSample>("mazaneh", 1))[0]?.seq).toBe(5);
    db.close();
  });
});

describe("TypedStore (chrome.storage.local wrapper)", () => {
  it("round-trips with validation and rejects newer schema versions", async () => {
    const backend = new MemoryBackend();
    const kv = new TypedStore(backend);
    await kv.write(KEYS.calibration, { mazanehPrice: "#p" });
    const isObj = (x: unknown): x is { mazanehPrice: string } => typeof x === "object" && x !== null && "mazanehPrice" in x;
    expect(await new TypedStore(backend).read(KEYS.calibration, isObj)).toEqual({ mazanehPrice: "#p" });
    backend.data.set(KEYS.calibration, JSON.stringify({ v: 999, savedAtUtcMs: 0, data: { mazanehPrice: "#p" } }));
    expect(await kv.read(KEYS.calibration, isObj)).toBeNull();
    backend.data.set(KEYS.calibration, JSON.stringify({ v: 1, savedAtUtcMs: 0, data: 42 }));
    expect(await kv.read(KEYS.calibration, isObj)).toBeNull();
  });
});

describe("service-worker handler", () => {
  const FIXTURE_PAYLOAD = { currency: "USD", price: 3607.02, symbol: "XAU", updatedAt: "2026-12-23T00:02:37Z" };
  function make(backend = new MemoryBackend(), factory = new IDBFactory(), t = Date.parse("2026-12-23T00:02:40Z")) {
    let calls = 0;
    const handle = createHandler({
      kv: new TypedStore(backend, () => t),
      fetchJson: async () => ((calls += 1), { status: 200, json: FIXTURE_PAYLOAD }),
      openDb: () => HistoryDb.open(factory),
      now: () => t,
    });
    return { handle, backend, factory, calls: () => calls };
  }

  it("rejects messages from any URL other than the exact demo mazaneh page", async () => {
    const { handle } = make();
    for (const u of [undefined, "https://daryagold.com/market/real/mazaneh", "https://www.daryagold.com/market/demo/mazaneh", "https://evil.com/"]) {
      expect(await handle({ type: "GET_OUNCE" }, u)).toEqual({ ok: false, error: "sender URL not allowed" });
    }
    expect(await handle({ type: "PLACE_ORDER" }, ALLOWED)).toEqual({ ok: false, error: "unknown message" });
  });

  it("records mazaneh samples and ounce observations to IndexedDB", async () => {
    const m = make();
    expect(await m.handle({ type: "RECORD_MAZANEH", sample: sample(1, 52737) }, ALLOWED)).toEqual({ ok: true });
    const r = await m.handle({ type: "GET_OUNCE" }, ALLOWED);
    expect(r.ok && "ounce" in r && r.ounce.freshness).toBe("FRESH");
    const stats = await m.handle({ type: "GET_STATS" }, ALLOWED);
    expect(stats).toEqual({ ok: true, stats: { mazanehRows: 1, ounceRows: 1, eventRows: 0 } });
  });

  it("after a service-worker restart, ounce cache and rate limit come from storage", async () => {
    const m = make();
    await m.handle({ type: "GET_OUNCE" }, ALLOWED);
    expect(m.calls()).toBe(1);
    // New handler = restarted worker, same storage backends.
    const m2 = make(m.backend, m.factory, Date.parse("2026-12-23T00:02:45Z"));
    const r = await m2.handle({ type: "GET_OUNCE" }, ALLOWED);
    expect(m2.calls()).toBe(0);
    expect(r.ok && "ounce" in r && r.ounce.fromCache).toBe(true);
    expect(r.ok && "ounce" in r && r.ounce.quote?.price).toBe(3607.02);
  });

  it("storage failures are reported, not swallowed", async () => {
    const backend = new MemoryBackend();
    backend.failWrites = true;
    const m = make(backend);
    const r = await m.handle({ type: "GET_OUNCE" }, ALLOWED);
    expect(r).toEqual({ ok: false, error: "storage write failed" });
  });
});
