/**
 * Cost and PnL module (spec §7, §7.1, §7.2). Pure, documented, numerically tested.
 *
 * Units: prices in mazaneh LINES; money in TOMAN. 1 line × volume 1 ≈ 23,000 toman (initial
 * assumption, validated against the page's «مقدار هر خط» when calibrated).
 *
 * PRICE BASIS RULE (no double counting of the spread):
 *  - EXECUTABLE basis: BUY enters at Ask and exits at Bid; SELL enters at Bid and exits at Ask
 *    (kinds ASK/BID or EXECUTABLE). The spread is already inside these prices → the spread cost
 *    is NOT subtracted again. Only commission and slippage are added.
 *  - THEORETICAL basis: both prices MID or DISPLAYED_INDICATIVE → the round-trip spread cost is
 *    subtracted EXACTLY ONCE, plus commission and slippage.
 *  - Any other combination (e.g. executable entry + mid exit, a BUY entered at a Bid) is rejected
 *    as MIXED/INVALID basis: no unlabeled mix of prices is allowed.
 *
 * Spread source for the theoretical basis: the configured round-trip assumption (12 lines) or the
 * spread displayed on the page («اسپرد»). Default policy "MAX" uses the larger (conservative)
 * because the meaning of the displayed spread is not yet confirmed (see REAL_PAGE_NOTES).
 */
import type { PriceKind } from "../market-data/types";

export type Side = "BUY" | "SELL";

export interface Priced {
  readonly value: number;
  readonly kind: PriceKind;
}

export interface CostConfig {
  readonly tomanPerLinePerVolume: number; // 23,000
  readonly roundTripSpreadLines: number; // 12 (initial assumption)
  readonly safetyMarginLines: number; // 4
  readonly commissionTomanPerVolume: number; // round trip, 0 unless observed
  readonly slippageLinesRoundTrip: number; // 0 unless measured
  readonly spreadPolicy: "CONFIG" | "DISPLAYED" | "MAX";
}

export const DEFAULT_COST_CONFIG: CostConfig = {
  tomanPerLinePerVolume: 23_000,
  roundTripSpreadLines: 12,
  safetyMarginLines: 4,
  commissionTomanPerVolume: 0,
  slippageLinesRoundTrip: 0,
  spreadPolicy: "MAX",
};

export class InvalidInput extends RangeError {}

function pos(name: string, v: number, allowZero = false): number {
  if (!Number.isFinite(v) || (allowZero ? v < 0 : v <= 0)) throw new InvalidInput(`invalid ${name}: ${v}`);
  return v;
}

export function validateConfig(c: CostConfig): CostConfig {
  pos("tomanPerLinePerVolume", c.tomanPerLinePerVolume);
  pos("roundTripSpreadLines", c.roundTripSpreadLines, true);
  pos("safetyMarginLines", c.safetyMarginLines, true);
  pos("commissionTomanPerVolume", c.commissionTomanPerVolume, true);
  pos("slippageLinesRoundTrip", c.slippageLinesRoundTrip, true);
  if (c.tomanPerLinePerVolume > 10_000_000) throw new InvalidInput("tomanPerLinePerVolume implausible");
  return c;
}

/** N lines for a volume, in toman. 12 lines × vol 1 = 276,000; 4 lines = 92,000. */
export function linesToToman(lines: number, volume: number, c: CostConfig = DEFAULT_COST_CONFIG): number {
  pos("lines", lines, true);
  pos("volume", volume);
  return lines * volume * validateConfig(c).tomanPerLinePerVolume;
}

/** Round-trip spread lines actually used for the theoretical basis. */
export function effectiveSpreadLines(c: CostConfig, displayedSpreadLines: number | null): { lines: number; source: "CONFIG" | "DISPLAYED" } {
  const shown = displayedSpreadLines !== null && Number.isFinite(displayedSpreadLines) && displayedSpreadLines >= 0 ? displayedSpreadLines : null;
  if (c.spreadPolicy === "DISPLAYED" && shown !== null) return { lines: shown, source: "DISPLAYED" };
  if (c.spreadPolicy === "MAX" && shown !== null && shown > c.roundTripSpreadLines) return { lines: shown, source: "DISPLAYED" };
  return { lines: c.roundTripSpreadLines, source: "CONFIG" };
}

/** Total round-trip transaction cost in lines for a given basis (spread only for THEORETICAL). */
export function roundTripCostLines(basis: "EXECUTABLE" | "THEORETICAL", c: CostConfig, displayedSpreadLines: number | null = null): number {
  validateConfig(c);
  const spread = basis === "THEORETICAL" ? effectiveSpreadLines(c, displayedSpreadLines).lines : 0;
  return spread + c.slippageLinesRoundTrip + c.commissionTomanPerVolume / c.tomanPerLinePerVolume;
}

export type Basis = "EXECUTABLE" | "THEORETICAL";

export function classifyBasis(side: Side, entry: PriceKind, exit: PriceKind): { ok: true; basis: Basis } | { ok: false; reason: string } {
  const exe = (k: PriceKind, want: "ASK" | "BID") => k === "EXECUTABLE" || k === want;
  const theo = (k: PriceKind) => k === "MID" || k === "DISPLAYED_INDICATIVE";
  if (side === "BUY" && exe(entry, "ASK") && exe(exit, "BID")) return { ok: true, basis: "EXECUTABLE" };
  if (side === "SELL" && exe(entry, "BID") && exe(exit, "ASK")) return { ok: true, basis: "EXECUTABLE" };
  if (theo(entry) && theo(exit)) return { ok: true, basis: "THEORETICAL" };
  return { ok: false, reason: `MIXED_OR_INVALID_PRICE_BASIS: ${side} entry=${entry} exit=${exit}` };
}

export interface PnlBreakdown {
  readonly basis: Basis;
  readonly grossLines: number;
  readonly grossToman: number;
  readonly spreadCostToman: number; // 0 on EXECUTABLE basis (already in prices)
  readonly otherCostToman: number; // commission + slippage
  readonly netToman: number;
  readonly spreadSource: "CONFIG" | "DISPLAYED" | "IN_PRICES";
}

export function computePnl(
  t: { side: Side; entry: Priced; exit: Priced; volume: number },
  c: CostConfig = DEFAULT_COST_CONFIG,
  displayedSpreadLines: number | null = null,
): PnlBreakdown {
  validateConfig(c);
  pos("entry", t.entry.value);
  pos("exit", t.exit.value);
  pos("volume", t.volume);
  if (t.volume > 1000) throw new InvalidInput("volume implausible");
  const b = classifyBasis(t.side, t.entry.kind, t.exit.kind);
  if (!b.ok) throw new InvalidInput(b.reason);
  const dir = t.side === "BUY" ? 1 : -1;
  const grossLines = dir * (t.exit.value - t.entry.value);
  const k = c.tomanPerLinePerVolume * t.volume;
  const spread = b.basis === "THEORETICAL" ? effectiveSpreadLines(c, displayedSpreadLines) : null;
  const spreadCostToman = spread ? spread.lines * k : 0;
  const otherCostToman = c.slippageLinesRoundTrip * k + c.commissionTomanPerVolume * t.volume;
  const grossToman = grossLines * k;
  return {
    basis: b.basis,
    grossLines,
    grossToman,
    spreadCostToman,
    otherCostToman,
    netToman: grossToman - spreadCostToman - otherCostToman,
    spreadSource: spread ? spread.source : "IN_PRICES",
  };
}

/**
 * Spec §7.2 sample 1 reconciliation. Facts: executable prices 52,737 → 52,720 (BUY), declared
 * actual −391,000; user's raw estimate −115,000; round-trip cost ≈ 276,000.
 *  - Arithmetic: −115,000 − 276,000 = −391,000 ✓.
 *  - Provenance: on an executable basis the price difference is −17 lines = −391,000 already
 *    (spread inside the prices), so −115,000 (= −5 lines) is NOT derivable from these prices.
 *    The raw figure's price type/moment/unit is unknown → DOCUMENTED CONFLICT. No formula is
 *    fabricated to make −115,000 appear.
 */
export interface ReconciliationResult {
  readonly status: "CONSISTENT" | "DOCUMENTED_CONFLICT";
  readonly arithmeticConsistent: boolean;
  readonly rawDerivableFromExecutablePrices: boolean;
  readonly executablePnlToman: number;
  readonly impliedRawLines: number;
  readonly noteFa: string;
}

export function reconcileRawVsFinal(
  s: { side: Side; entryExecutable: number; exitExecutable: number; volume: number; rawToman: number; costToman: number; finalToman: number },
  c: CostConfig = DEFAULT_COST_CONFIG,
): ReconciliationResult {
  const exe = computePnl({ side: s.side, entry: { value: s.entryExecutable, kind: "EXECUTABLE" }, exit: { value: s.exitExecutable, kind: "EXECUTABLE" }, volume: s.volume }, { ...c, slippageLinesRoundTrip: 0, commissionTomanPerVolume: 0 });
  const arithmetic = Math.abs(s.rawToman - s.costToman - s.finalToman) < 0.5;
  const derivable = Math.abs(exe.grossToman - s.rawToman) < 0.5;
  const finalMatches = Math.abs(exe.netToman - s.finalToman) < 0.5;
  const consistent = arithmetic && derivable && finalMatches;
  return {
    status: consistent ? "CONSISTENT" : "DOCUMENTED_CONFLICT",
    arithmeticConsistent: arithmetic,
    rawDerivableFromExecutablePrices: derivable,
    executablePnlToman: exe.netToman,
    impliedRawLines: s.rawToman / (c.tomanPerLinePerVolume * s.volume),
    noteFa: consistent
      ? "اعداد با مبنای قیمت اجرایی سازگارند."
      : "تعارض مستند: عدد خام از اختلاف قیمت‌های اجرایی به‌دست نمی‌آید؛ نوع قیمت، لحظه و واحد عدد خام نامعلوم است. فرمولی برای پاس‌کردن آزمون ساخته نشده است.",
  };
}

/** Margin sufficiency against PORTFOLIO value (never total balance) — spec §10. */
export function marginCheck(i: { portfolioValue: number | null; blockedAmount: number | null; marginPerVolume: number | null; volume: number }):
  | { ok: true; maxVolumeByMargin: number }
  | { ok: false; reason: "PORTFOLIO_UNKNOWN" | "MARGIN_UNKNOWN" | "BLOCKED_UNKNOWN" | "INVALID_VOLUME" | "INSUFFICIENT_PORTFOLIO" } {
  if (i.portfolioValue === null || !Number.isFinite(i.portfolioValue) || i.portfolioValue < 0) return { ok: false, reason: "PORTFOLIO_UNKNOWN" };
  if (i.marginPerVolume === null || !Number.isFinite(i.marginPerVolume) || i.marginPerVolume <= 0) return { ok: false, reason: "MARGIN_UNKNOWN" };
  if (i.blockedAmount === null || !Number.isFinite(i.blockedAmount) || i.blockedAmount < 0) return { ok: false, reason: "BLOCKED_UNKNOWN" };
  if (!Number.isFinite(i.volume) || i.volume <= 0) return { ok: false, reason: "INVALID_VOLUME" };
  const free = i.portfolioValue - i.blockedAmount;
  const maxVol = Math.floor((free / i.marginPerVolume) * 2) / 2; // half-unit steps («نیم واحدی»)
  if (i.volume * i.marginPerVolume > free) return { ok: false, reason: "INSUFFICIENT_PORTFOLIO" };
  return { ok: true, maxVolumeByMargin: maxVol };
}
