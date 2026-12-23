/**
 * Daily trade management (spec §11). Pure, immutable ledger; persisted by the caller (IndexedDB).
 *
 *  - Trading day = calendar date in a CONFIGURED IANA zone (default Asia/Tehran), computed with
 *    Intl from the UTC clock. An invalid zone ⇒ the day is UNKNOWN ⇒ no entry.
 *  - Rollover happens only when the computed date moves FORWARD. A date that moves backwards or a
 *    clock that jumps back > 5 min is a CLOCK_ANOMALY: counters are NOT reset and entries are
 *    blocked until the clock is sane again (prevents a cap bypass by changing the system clock).
 *    Changing the configured zone re-anchors the day key without resetting counters.
 *  - `demoExecutions` counts REAL demo executions only (reserved before actuation, released if
 *    the page shows the order never opened). Dry-run entries have their own counter and can never
 *    touch the real counter.
 *  - Daily loss uses ACTUAL portfolio PnL (PortfolioAfter − PortfolioBefore), not the theoretical
 *    PnL. A closed trade whose actual PnL could not be read makes the day's loss unknown ⇒ entries
 *    blocked until an explicit user reset.
 *  - Reset = explicit user action: zeroes today's counters, archives them (endedBy USER_RESET) and
 *    appends a reset record. Trade history is never touched; cooldown is not cleared by a reset.
 */
import type { RiskSettings } from "./profiles";
import { isValidTimeZone } from "./profiles";

export const LEDGER_SCHEMA = 1;
const MAX_DAYS_KEPT = 120;
const MAX_RESETS_KEPT = 200;
export const CLOCK_BACKWARD_TOLERANCE_MS = 5 * 60_000;

export interface DaySummary {
  readonly day: string;
  readonly demoExecutions: number;
  readonly dryRunEntries: number;
  readonly realizedActualPnlToman: number;
  readonly unknownPnlTrades: number;
  readonly endedBy: "ROLLOVER" | "USER_RESET";
  readonly endedAtUtcMs: number;
}

export interface ResetRecord {
  readonly atUtcMs: number;
  readonly day: string | null;
  readonly previous: { readonly demoExecutions: number; readonly dryRunEntries: number; readonly realizedActualPnlToman: number; readonly unknownPnlTrades: number };
}

export interface DailyLedger {
  readonly schema: number;
  readonly tradingDay: string | null;
  readonly timeZone: string;
  readonly demoExecutions: number;
  readonly dryRunEntries: number;
  readonly realizedActualPnlToman: number;
  readonly unknownPnlTrades: number;
  readonly lastExitAtUtcMs: number | null;
  readonly lastSeenUtcMs: number | null;
  readonly clockAnomaly: boolean;
  readonly days: readonly DaySummary[];
  readonly resets: readonly ResetRecord[];
}

export const EMPTY_LEDGER: DailyLedger = {
  schema: LEDGER_SCHEMA,
  tradingDay: null,
  timeZone: "Asia/Tehran",
  demoExecutions: 0,
  dryRunEntries: 0,
  realizedActualPnlToman: 0,
  unknownPnlTrades: 0,
  lastExitAtUtcMs: null,
  lastSeenUtcMs: null,
  clockAnomaly: false,
  days: [],
  resets: [],
};

export function isDailyLedger(x: unknown): x is DailyLedger {
  if (typeof x !== "object" || x === null) return false;
  const l = x as Record<string, unknown>;
  const n = (k: string) => typeof l[k] === "number" && Number.isFinite(l[k] as number);
  return (
    l["schema"] === LEDGER_SCHEMA &&
    (l["tradingDay"] === null || typeof l["tradingDay"] === "string") &&
    typeof l["timeZone"] === "string" &&
    n("demoExecutions") &&
    n("dryRunEntries") &&
    n("realizedActualPnlToman") &&
    n("unknownPnlTrades") &&
    (l["lastExitAtUtcMs"] === null || n("lastExitAtUtcMs")) &&
    (l["lastSeenUtcMs"] === null || n("lastSeenUtcMs")) &&
    typeof l["clockAnomaly"] === "boolean" &&
    Array.isArray(l["days"]) &&
    Array.isArray(l["resets"])
  );
}

/** Calendar date (YYYY-MM-DD) of a UTC instant in an IANA zone; null if the zone is invalid. */
export function tradingDayOf(utcMs: number, timeZone: string): string | null {
  if (!Number.isFinite(utcMs) || !isValidTimeZone(timeZone)) return null;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(utcMs);
  const g = (t: string) => parts.find((p) => p.type === t)?.value;
  const y = g("year");
  const m = g("month");
  const d = g("day");
  if (!y || !m || !d || !/^\d{4}$/.test(y) || !/^\d{2}$/.test(m) || !/^\d{2}$/.test(d)) return null;
  return `${y}-${m}-${d}`;
}

const counters = (l: DailyLedger) => ({ demoExecutions: l.demoExecutions, dryRunEntries: l.dryRunEntries, realizedActualPnlToman: l.realizedActualPnlToman, unknownPnlTrades: l.unknownPnlTrades });
const zero = { demoExecutions: 0, dryRunEntries: 0, realizedActualPnlToman: 0, unknownPnlTrades: 0 };
const keepLast = <T>(a: readonly T[], n: number): T[] => a.slice(Math.max(0, a.length - n));

/** Applies the clock: detects anomalies and rolls the day forward when the date in `timeZone` advances. */
export function rollover(l: DailyLedger, nowUtcMs: number, timeZone: string): DailyLedger {
  const day = tradingDayOf(nowUtcMs, timeZone);
  const backwards = l.lastSeenUtcMs !== null && nowUtcMs < l.lastSeenUtcMs - CLOCK_BACKWARD_TOLERANCE_MS;
  if (day === null) return { ...l, timeZone, clockAnomaly: backwards || l.clockAnomaly };
  if (backwards || (l.tradingDay !== null && day < l.tradingDay && l.timeZone === timeZone)) {
    // Never reset on a clock that went back; keep the higher-water mark of lastSeen.
    return { ...l, clockAnomaly: true };
  }
  const lastSeen = Math.max(nowUtcMs, l.lastSeenUtcMs ?? nowUtcMs);
  if (l.tradingDay === null) return { ...l, tradingDay: day, timeZone, lastSeenUtcMs: lastSeen, clockAnomaly: false };
  // Changing the zone re-anchors the day key but KEEPS today's counters (a zone change must
  // never be a way to reset the trade or loss cap). The next forward date change archives them.
  if (l.timeZone !== timeZone) return { ...l, tradingDay: day, timeZone, lastSeenUtcMs: lastSeen, clockAnomaly: false };
  if (day > l.tradingDay) {
    const summary: DaySummary = { day: l.tradingDay, ...counters(l), endedBy: "ROLLOVER", endedAtUtcMs: nowUtcMs };
    // A loss whose actual value is unknown carries over as "unknown" until the user resets.
    return { ...l, ...zero, unknownPnlTrades: l.unknownPnlTrades, tradingDay: day, timeZone, lastSeenUtcMs: lastSeen, clockAnomaly: false, days: keepLast([...l.days, summary], MAX_DAYS_KEPT) };
  }
  return { ...l, timeZone, lastSeenUtcMs: lastSeen, clockAnomaly: false };
}

export type DailyBlock = "DAY_UNKNOWN" | "CLOCK_ANOMALY" | "DAILY_TRADE_CAP" | "DAILY_LOSS_CAP" | "DAILY_PNL_UNKNOWN" | "COOLDOWN";
export const DAILY_FA: Readonly<Record<DailyBlock, string>> = {
  DAY_UNKNOWN: "روز معاملاتی نامشخص است (منطقهٔ زمانی نامعتبر)",
  CLOCK_ANOMALY: "ساعت سیستم به عقب برگشته است",
  DAILY_TRADE_CAP: "سقف تعداد معاملات روزانه پر شده است",
  DAILY_LOSS_CAP: "سقف زیان روزانه (بر اساس تغییر واقعی پرتفو) رسیده است",
  DAILY_PNL_UNKNOWN: "سود/زیان واقعی یک معاملهٔ امروز نامشخص است",
  COOLDOWN: "دورهٔ آرامش پس از معامله",
};

export function remainingDailyLossToman(l: DailyLedger, s: Pick<RiskSettings, "dailyLossCapToman">): number {
  return Math.max(0, s.dailyLossCapToman - Math.max(0, -l.realizedActualPnlToman));
}

export function dailyBlocks(l: DailyLedger, s: Pick<RiskSettings, "dailyTradeCap" | "dailyLossCapToman" | "cooldownMs" | "tradingDayTimeZone">, nowUtcMs: number): DailyBlock[] {
  const r: DailyBlock[] = [];
  const day = tradingDayOf(nowUtcMs, s.tradingDayTimeZone);
  if (day === null || l.tradingDay === null || day !== l.tradingDay) r.push("DAY_UNKNOWN");
  if (l.clockAnomaly) r.push("CLOCK_ANOMALY");
  if (l.demoExecutions >= s.dailyTradeCap) r.push("DAILY_TRADE_CAP");
  if (remainingDailyLossToman(l, s) <= 0) r.push("DAILY_LOSS_CAP");
  if (l.unknownPnlTrades > 0) r.push("DAILY_PNL_UNKNOWN");
  if (l.lastExitAtUtcMs !== null && nowUtcMs - l.lastExitAtUtcMs < s.cooldownMs) r.push("COOLDOWN");
  return r;
}

/** Reserve one REAL demo execution before actuation (persisted first, so a crash cannot lose it). */
export const reserveDemoExecution = (l: DailyLedger): DailyLedger => ({ ...l, demoExecutions: l.demoExecutions + 1 });
/** Release a reservation when the page proves the order never opened (phantom). */
export const releaseDemoExecution = (l: DailyLedger): DailyLedger => ({ ...l, demoExecutions: Math.max(0, l.demoExecutions - 1) });
/** Dry-run hypothetical entry: separate counter only. */
export const recordDryRunEntry = (l: DailyLedger): DailyLedger => ({ ...l, dryRunEntries: l.dryRunEntries + 1 });

export function recordClosedTrade(l: DailyLedger, actualPnlToman: number | null, exitAtUtcMs: number): DailyLedger {
  if (actualPnlToman === null || !Number.isFinite(actualPnlToman)) return { ...l, unknownPnlTrades: l.unknownPnlTrades + 1, lastExitAtUtcMs: exitAtUtcMs };
  return { ...l, realizedActualPnlToman: l.realizedActualPnlToman + actualPnlToman, lastExitAtUtcMs: exitAtUtcMs };
}

/** Explicit user reset of today's counters. History (trades, day summaries) is preserved. */
export function userReset(l: DailyLedger, nowUtcMs: number): DailyLedger {
  const rec: ResetRecord = { atUtcMs: nowUtcMs, day: l.tradingDay, previous: counters(l) };
  const summary: DaySummary | null = l.tradingDay ? { day: l.tradingDay, ...counters(l), endedBy: "USER_RESET", endedAtUtcMs: nowUtcMs } : null;
  return { ...l, ...zero, days: summary ? keepLast([...l.days, summary], MAX_DAYS_KEPT) : l.days, resets: keepLast([...l.resets, rec], MAX_RESETS_KEPT) };
}
