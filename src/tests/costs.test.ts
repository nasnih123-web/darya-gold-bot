// Spec §19 numeric tests for the cost / PnL module. Sample trades are the four from spec §7.2.
import { classifyBasis, computePnl, DEFAULT_COST_CONFIG as C, effectiveSpreadLines, InvalidInput, linesToToman, marginCheck, reconcileRawVsFinal, roundTripCostLines } from "../core/accounting/costs";

describe("cost arithmetic", () => {
  it("12 lines for volume 1 = 276,000 toman", () => expect(linesToToman(12, 1)).toBe(276_000));
  it("4-line safety margin for volume 1 = 92,000 toman", () => expect(linesToToman(4, 1)).toBe(92_000));
  it("cost scales linearly with volume", () => {
    expect(linesToToman(12, 2)).toBe(552_000);
    expect(linesToToman(12, 0.5)).toBe(138_000);
    expect(linesToToman(4, 3)).toBe(276_000);
  });
  it("rejects negative / non-finite / implausible inputs", () => {
    expect(() => linesToToman(-1, 1)).toThrow(InvalidInput);
    expect(() => linesToToman(12, 0)).toThrow(InvalidInput);
    expect(() => linesToToman(12, Number.NaN)).toThrow(InvalidInput);
    expect(() => computePnl({ side: "BUY", entry: { value: -5, kind: "ASK" }, exit: { value: 1, kind: "BID" }, volume: 1 })).toThrow(InvalidInput);
    expect(() => computePnl({ side: "BUY", entry: { value: 5, kind: "ASK" }, exit: { value: 1, kind: "BID" }, volume: 5000 })).toThrow(InvalidInput);
    expect(() => linesToToman(1, 1, { ...C, tomanPerLinePerVolume: 0 })).toThrow(InvalidInput);
  });
});

describe("price basis / no double counting of the spread", () => {
  it("Bid/Ask roles: BUY = Ask→Bid, SELL = Bid→Ask; anything else is rejected", () => {
    expect(classifyBasis("BUY", "ASK", "BID")).toEqual({ ok: true, basis: "EXECUTABLE" });
    expect(classifyBasis("SELL", "BID", "ASK")).toEqual({ ok: true, basis: "EXECUTABLE" });
    expect(classifyBasis("BUY", "BID", "ASK").ok).toBe(false);
    expect(classifyBasis("BUY", "ASK", "MID").ok).toBe(false); // mixed
    expect(classifyBasis("SELL", "MID", "DISPLAYED_INDICATIVE")).toEqual({ ok: true, basis: "THEORETICAL" });
  });
  it("executable basis: spread NOT subtracted again", () => {
    const p = computePnl({ side: "BUY", entry: { value: 52_737, kind: "ASK" }, exit: { value: 52_720, kind: "BID" }, volume: 1 });
    expect(p.spreadCostToman).toBe(0);
    expect(p.netToman).toBe(-391_000);
    expect(p.spreadSource).toBe("IN_PRICES");
  });
  it("theoretical (mid) basis: spread subtracted exactly once", () => {
    const p = computePnl({ side: "BUY", entry: { value: 52_700, kind: "MID" }, exit: { value: 52_720, kind: "MID" }, volume: 1 });
    expect(p.grossToman).toBe(460_000);
    expect(p.spreadCostToman).toBe(276_000);
    expect(p.netToman).toBe(184_000);
  });
  it("displayed spread policy: MAX is conservative, DISPLAYED uses the page value", () => {
    expect(effectiveSpreadLines(C, 3)).toEqual({ lines: 12, source: "CONFIG" });
    expect(effectiveSpreadLines(C, 15)).toEqual({ lines: 15, source: "DISPLAYED" });
    expect(effectiveSpreadLines({ ...C, spreadPolicy: "DISPLAYED" }, 3)).toEqual({ lines: 3, source: "DISPLAYED" });
    expect(effectiveSpreadLines({ ...C, spreadPolicy: "DISPLAYED" }, null)).toEqual({ lines: 12, source: "CONFIG" });
    expect(roundTripCostLines("EXECUTABLE", C, 3)).toBe(0);
    expect(roundTripCostLines("THEORETICAL", C, null)).toBe(12);
  });
});

describe("spec §7.2 sample trades (executable basis, volume 1)", () => {
  it.each([
    ["BUY", 52_737, 52_720, -391_000],
    ["BUY", 52_742, 52_728, -322_000],
    ["SELL", 52_634, 52_639, -115_000],
    ["BUY", 52_624, 52_616, -184_000],
  ] as const)("%s %d → %d = %d toman", (side, en, ex, want) => {
    const entryKind = side === "BUY" ? "ASK" : "BID";
    const exitKind = side === "BUY" ? "BID" : "ASK";
    expect(computePnl({ side, entry: { value: en, kind: entryKind }, exit: { value: ex, kind: exitKind }, volume: 1 }).netToman).toBe(want);
  });

  it("raw 115,000 vs final 391,000 (sample 1) is a DOCUMENTED CONFLICT, not faked", () => {
    const r = reconcileRawVsFinal({ side: "BUY", entryExecutable: 52_737, exitExecutable: 52_720, volume: 1, rawToman: -115_000, costToman: 276_000, finalToman: -391_000 });
    expect(r.arithmeticConsistent).toBe(true); // −115,000 − 276,000 = −391,000
    expect(r.rawDerivableFromExecutablePrices).toBe(false); // 17 lines = 391,000, not 115,000
    expect(r.executablePnlToman).toBe(-391_000);
    expect(r.impliedRawLines).toBe(-5);
    expect(r.status).toBe("DOCUMENTED_CONFLICT");
  });
});

describe("margin vs PORTFOLIO (spec §10, §19)", () => {
  it("portfolio 1,000,000 vs margin 2,300,000 is rejected even with total balance 999,000,000", () => {
    const totalBalance = 999_000_000; // deliberately unused by marginCheck
    void totalBalance;
    expect(marginCheck({ portfolioValue: 1_000_000, blockedAmount: 0, marginPerVolume: 2_300_000, volume: 1 })).toEqual({ ok: false, reason: "INSUFFICIENT_PORTFOLIO" });
  });
  it("volume limited by portfolio, half-unit steps", () => {
    expect(marginCheck({ portfolioValue: 3_932_000, blockedAmount: 0, marginPerVolume: 2_300_000, volume: 1 })).toEqual({ ok: true, maxVolumeByMargin: 1.5 });
    expect(marginCheck({ portfolioValue: 3_932_000, blockedAmount: 0, marginPerVolume: 2_300_000, volume: 2 }).ok).toBe(false);
  });
  it("unreadable margin / portfolio blocks (no click can follow)", () => {
    expect(marginCheck({ portfolioValue: 5e6, blockedAmount: 0, marginPerVolume: null, volume: 1 })).toEqual({ ok: false, reason: "MARGIN_UNKNOWN" });
    expect(marginCheck({ portfolioValue: null, blockedAmount: 0, marginPerVolume: 2.3e6, volume: 1 })).toEqual({ ok: false, reason: "PORTFOLIO_UNKNOWN" });
    expect(marginCheck({ portfolioValue: 5e6, blockedAmount: null, marginPerVolume: 2.3e6, volume: 1 })).toEqual({ ok: false, reason: "BLOCKED_UNKNOWN" });
  });
});
