// Export + storage v2 tests. All rows are FIXTURE data.
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { HistoryDb } from "../storage/history-db";
import { buildBundle, csvField, mazanehCsv, ounceCsv } from "../core/export/export";
import type { MazanehSample, OunceQuote } from "../core/market-data/types";

const T0 = Date.UTC(2026, 11, 23, 8, 0, 0);
const ms = (seq: number, price: number, off = seq): MazanehSample => ({ tsUtcMs: T0 + off * 1000, price, kind: "DISPLAYED_INDICATIVE", selector: "#FIXTURE", seq });
const oq = (pubOff: number | null, recvOff: number, price: number): OunceQuote => ({
  sourceId: "FIXTURE", sourceName: "FIXTURE", price, kind: "DISPLAYED_INDICATIVE", bid: null, ask: null,
  updatedAtUtcMs: pubOff === null ? null : T0 + pubOff * 1000, receivedAtUtcMs: T0 + recvOff * 1000,
});

describe("HistoryDb v2 dedupe / retention / range", () => {
  it("does not store the same mazaneh change or ounce quote twice", async () => {
    const db = await HistoryDb.open(new IDBFactory());
    expect(await db.addMazaneh(ms(1, 52700))).toBe(true);
    expect(await db.addMazaneh(ms(1, 52700))).toBe(false);
    expect(await db.addOunce(oq(0, 2, 2600))).toBe(true);
    expect(await db.addOunce(oq(0, 17, 2600))).toBe(false); // same updatedAt+price, later receive
    expect(await db.addOunce(oq(30, 32, 2600))).toBe(true); // new publication, same price
    expect(await db.count("mazaneh")).toBe(1);
    expect(await db.count("ounce")).toBe(2);
    db.close();
  });
  it("prunes rows older than the retention age", async () => {
    let now = T0;
    const db = await HistoryDb.open(new IDBFactory(), 1000, 60_000, () => now);
    await db.addMazaneh(ms(1, 1, 0));
    await db.addMazaneh(ms(2, 2, 100));
    now = T0 + 120_000;
    expect(await db.prune()).toBe(1);
    expect((await db.all<MazanehSample>("mazaneh")).map((r) => r.price)).toEqual([2]);
    db.close();
  });
  it("range query by time", async () => {
    const db = await HistoryDb.open(new IDBFactory());
    for (let i = 1; i <= 5; i++) await db.addMazaneh(ms(i, 52700 + i));
    const r = await db.range<MazanehSample>("mazaneh", T0 + 2000, T0 + 4000);
    expect(r.map((x) => x.seq)).toEqual([2, 3, 4]);
    db.close();
  });
  it("upgrades a v1 database without losing rows", async () => {
    const factory = new IDBFactory();
    await new Promise<void>((resolve, reject) => {
      const o = factory.open("darya-gold-bot", 1);
      o.onupgradeneeded = () => {
        const d = o.result;
        d.createObjectStore("mazaneh", { autoIncrement: true }).createIndex("ts", "tsUtcMs");
        d.createObjectStore("ounce", { autoIncrement: true }).createIndex("ts", "receivedAtUtcMs");
        d.createObjectStore("events", { autoIncrement: true }).createIndex("ts", "tsUtcMs");
        o.transaction!.objectStore("mazaneh").add(ms(1, 52700));
      };
      o.onsuccess = () => (o.result.close(), resolve());
      o.onerror = () => reject(o.error);
    });
    const db = await HistoryDb.open(factory);
    expect(await db.count("mazaneh")).toBe(1);
    expect(await db.addMazaneh(ms(2, 52701))).toBe(true);
    db.close();
  });
});

describe("CSV / JSON export", () => {
  it("escapes fields and neutralises spreadsheet formulas", () => {
    expect(csvField('a,"b"')).toBe('"a,""b"""');
    expect(csvField("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvField(-5)).toBe("-5");
    expect(csvField(null)).toBe("");
    expect(csvField(Number.NaN)).toBe("");
  });
  it("labels provenance and writes UTC ms + ISO", () => {
    const csv = mazanehCsv([ms(1, 52700)], "FIXTURE_TEST_DATA");
    expect(csv.split("\r\n")[1]).toBe(`FIXTURE_TEST_DATA,${T0 + 1000},2026-12-23T08:00:01.000Z,52700,DISPLAYED_INDICATIVE,#FIXTURE,1`);
    const oc = ounceCsv([oq(0, 3, 2600), oq(null, 5, 2601)], "FIXTURE_TEST_DATA").split("\r\n");
    expect(oc[1]!.endsWith(",3000")).toBe(true);
    expect(oc[2]).toContain(",,,"); // missing updatedAt stays empty, never the receive time
  });
  it("bundle strips storage-internal keys and carries the label", () => {
    const b = buildBundle({ mazaneh: [{ ...ms(1, 1), dk: "x" } as MazanehSample], ounce: [], events: [] }, "FIXTURE_TEST_DATA", T0);
    expect(b.provenance).toBe("FIXTURE_TEST_DATA");
    expect(b.mazaneh[0]).not.toHaveProperty("dk");
    expect(b.exportedAtIso).toBe("2026-12-23T08:00:00.000Z");
  });
});

describe("demo trade export (§17)", () => {
  it("CSV has every §17 column, joins lists, escapes text, and JSON bundle is labelled", async () => {
    const { TRADE_CSV_COLUMNS, tradesCsv, tradesBundle } = await import("../core/execution/trade-record");
    const need = ["id", "createdAtUtcMs", "side", "volume", "entryDisplayedPrice", "entryPriceKind", "exitDisplayedPrice", "exitPriceKind", "bid", "ask", "totalBalanceBefore", "portfolioBefore", "totalBalanceAfter", "portfolioAfter", "blockedBefore", "blockedAfterEntry", "estimatedSpreadCostToman", "detectedActualCostToman", "theoreticalGrossToman", "theoreticalNetToman", "actualPnlToman", "takeProfitToman", "stopLossToman", "entryReason", "exitReason", "durationMs", "model", "strategyVersion", "dataQuality", "pageConfirmation"];
    for (const c of need) expect(TRADE_CSV_COLUMNS).toContain(c);
    const row = Object.fromEntries(TRADE_CSV_COLUMNS.map((c) => [c, null])) as Record<string, unknown>;
    Object.assign(row, { provenance: "FIXTURE_TEST_DATA", id: "t1", createdAtUtcMs: 1, side: "BUY", volume: 1, entryReason: 'a,"b"', contaminationReasons: ["X", "Y"], actualPnlContaminated: true, pageConfirmation: "NOT_OPENED", exitReason: "=cmd" });
    const csv = tradesCsv([row as never]);
    const [head, line] = csv.trim().split("\r\n");
    expect(head!.split(",")).toEqual([...TRADE_CSV_COLUMNS]);
    expect(line).toContain('"a,""b"""');
    expect(line).toContain("X|Y");
    expect(line).toContain("true");
    expect(line).toContain("'=cmd");
    const b = tradesBundle([row as never], 0);
    expect(b.kind).toBe("DEMO_TRADES");
    expect(b.note).toMatch(/NOT_OPENED/);
  });
});
