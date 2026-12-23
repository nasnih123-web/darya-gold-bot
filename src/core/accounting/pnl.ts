/**
 * Minimal, documented PnL primitive used only to test the spec §7.2 samples in Phase 1.
 * Executable-price basis: Buy enters at Ask and exits at Bid; Sell enters at Bid and exits at Ask.
 * On this basis the spread is already inside the prices and MUST NOT be subtracted again (§7.1).
 * The full cost/PnL engine is a later phase.
 */
export type Side = "BUY" | "SELL";

export interface ExecutablePriceTrade {
  readonly side: Side;
  /** Executable entry price (Ask for BUY, Bid for SELL), in mazaneh lines. */
  readonly entryExecutable: number;
  /** Executable exit price (Bid for BUY, Ask for SELL), in mazaneh lines. */
  readonly exitExecutable: number;
  readonly volume: number;
}

export function executablePnlToman(t: ExecutablePriceTrade, tomanPerLinePerVolume: number): number {
  for (const [k, v] of Object.entries({ entry: t.entryExecutable, exit: t.exitExecutable, volume: t.volume, vpl: tomanPerLinePerVolume })) {
    if (!Number.isFinite(v) || v <= 0) throw new RangeError(`invalid ${k}: ${v}`);
  }
  const dir = t.side === "BUY" ? 1 : -1;
  return dir * (t.exitExecutable - t.entryExecutable) * tomanPerLinePerVolume * t.volume;
}

/** Cost of N lines for a given volume (used for the 12-line / 4-line checks). */
export function linesToToman(lines: number, volume: number, tomanPerLinePerVolume: number): number {
  if (![lines, volume, tomanPerLinePerVolume].every((x) => Number.isFinite(x) && x >= 0)) throw new RangeError("invalid input");
  return lines * volume * tomanPerLinePerVolume;
}
