/**
 * CSV / JSON export of logged data (spec §17). Pure functions: no DOM, no storage.
 * Every export carries a provenance label so FIXTURE/test data can never be mistaken for real
 * logged data, and every timestamp is written as both UTC epoch ms and ISO-8601 UTC.
 */
import type { MazanehSample, OunceQuote } from "../market-data/types";

export type Provenance = "REAL_LOGGED" | "FIXTURE_TEST_DATA" | "SIMULATION";
export const EXPORT_SCHEMA_VERSION = 1;

export interface ExportEvent {
  readonly tsUtcMs: number;
  readonly level: string;
  readonly code: string;
  readonly message: string;
}

export interface ExportBundle {
  readonly schema: number;
  readonly provenance: Provenance;
  readonly exportedAtUtcMs: number;
  readonly exportedAtIso: string;
  readonly note: string;
  readonly mazaneh: readonly MazanehSample[];
  readonly ounce: readonly OunceQuote[];
  readonly events: readonly ExportEvent[];
}

/**
 * ISO-8601 UTC built from UTC components (does not rely on Date.prototype.toISOString, which was
 * observed to be overridden in one development environment).
 */
export function isoUtc(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getUTCFullYear(), 4)}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}.${p(d.getUTCMilliseconds(), 3)}Z`;
}
const iso = isoUtc;

/** RFC 4180 field escaping; formula-leading characters are neutralised for spreadsheet safety. */
export function csvField(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = typeof v === "number" ? (Number.isFinite(v) ? String(v) : "") : String(v);
  if (/^[=+\-@\t\r]/.test(s) && typeof v !== "number") s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return [header.map(csvField).join(","), ...rows.map((r) => r.map(csvField).join(","))].join("\r\n") + "\r\n";
}

export function mazanehCsv(rows: readonly MazanehSample[], provenance: Provenance): string {
  return toCsv(
    ["provenance", "ts_utc_ms", "ts_utc_iso", "price", "price_kind", "selector", "seq"],
    rows.map((r) => [provenance, r.tsUtcMs, iso(r.tsUtcMs), r.price, r.kind, r.selector, r.seq]),
  );
}

export function ounceCsv(rows: readonly OunceQuote[], provenance: Provenance): string {
  return toCsv(
    ["provenance", "source_id", "price", "price_kind", "bid", "ask", "updated_at_utc_ms", "updated_at_utc_iso", "received_at_utc_ms", "received_at_utc_iso", "receive_minus_publish_ms"],
    rows.map((r) => [
      provenance,
      r.sourceId,
      r.price,
      r.kind,
      r.bid,
      r.ask,
      r.updatedAtUtcMs,
      iso(r.updatedAtUtcMs),
      r.receivedAtUtcMs,
      iso(r.receivedAtUtcMs),
      r.updatedAtUtcMs === null ? null : r.receivedAtUtcMs - r.updatedAtUtcMs,
    ]),
  );
}

export function eventsCsv(rows: readonly ExportEvent[], provenance: Provenance): string {
  return toCsv(["provenance", "ts_utc_ms", "ts_utc_iso", "level", "code", "message"], rows.map((r) => [provenance, r.tsUtcMs, iso(r.tsUtcMs), r.level, r.code, r.message]));
}

/** Removes storage-internal fields (e.g. dedupe key) so the export holds only domain data. */
function clean<T extends object>(rows: readonly T[]): T[] {
  return rows.map((r) => {
    const { dk: _dk, ...rest } = r as T & { dk?: unknown };
    void _dk;
    return rest as T;
  });
}

export function buildBundle(
  data: { mazaneh: readonly MazanehSample[]; ounce: readonly OunceQuote[]; events: readonly ExportEvent[] },
  provenance: Provenance,
  nowUtcMs: number,
): ExportBundle {
  return {
    schema: EXPORT_SCHEMA_VERSION,
    provenance,
    exportedAtUtcMs: nowUtcMs,
    exportedAtIso: iso(nowUtcMs),
    note:
      provenance === "REAL_LOGGED"
        ? "داده‌های ثبت‌شده از صفحهٔ دموی مظنه و منبع عمومی اونس. زمان‌ها UTC میلی‌ثانیه."
        : provenance === "FIXTURE_TEST_DATA"
          ? "دادهٔ ساختگی آزمون (FIXTURE) — داده‌ی واقعی بازار نیست."
          : "نتیجهٔ شبیه‌سازی — معاملهٔ واقعی دمو نیست.",
    mazaneh: clean(data.mazaneh),
    ounce: clean(data.ounce),
    events: clean(data.events),
  };
}
