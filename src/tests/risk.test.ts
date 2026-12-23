// Phase 5: risk profiles, volume sizing, TP/SL vs cost, daily ledger. Pure unit tests.
import { DEFAULT_PROFILES, DEFAULT_RISK_SETTINGS, PROFILE_IDS, isRiskSettings, isValidTimeZone, validateRiskSettings, type RiskSettings } from "../core/risk/profiles";
import { checkTpSl, computeVolume, floorStep } from "../core/risk/sizing";
import {
  EMPTY_LEDGER,
  dailyBlocks,
  isDailyLedger,
  recordClosedTrade,
  recordDryRunEntry,
  releaseDemoExecution,
  remainingDailyLossToman,
  reserveDemoExecution,
  rollover,
  tradingDayOf,
  userReset,
} from "../core/risk/daily";
import { marginCheck } from "../core/accounting/costs";

const BAL = DEFAULT_PROFILES.BALANCED;
const auto = { volumeMode: "AUTO" as const, manualVolume: null, volumeStep: 1 as const };

describe("profiles", () => {
  it("three profiles, each with every §10 field, all valid", () => {
    expect(PROFILE_IDS).toEqual(["CONSERVATIVE", "BALANCED", "AGGRESSIVE"]);
    for (const id of PROFILE_IDS) {
      const p = DEFAULT_PROFILES[id];
      for (const k of ["riskPctOfPortfolio", "maxVolume", "takeProfitToman", "stopLossToman", "minNetEdgeToman", "safetyMarginLines", "maxExposurePctOfPortfolio"] as const) expect(Number.isFinite(p[k])).toBe(true);
    }
    expect(validateRiskSettings(DEFAULT_RISK_SETTINGS)).toEqual([]);
    expect(isRiskSettings(DEFAULT_RISK_SETTINGS)).toBe(true);
  });
  it("balanced keeps the spec initial TP 500k / SL 300k and margin semantics start unconfirmed", () => {
    expect(BAL.takeProfitToman).toBe(500_000);
    expect(BAL.stopLossToman).toBe(300_000);
    expect(DEFAULT_RISK_SETTINGS.marginIsPerUnitConfirmed).toBe(false);
  });
  it("aggressive still has finite caps (does not remove risk control)", () => {
    const a = DEFAULT_PROFILES.AGGRESSIVE;
    expect(a.maxVolume).toBeLessThanOrEqual(100);
    expect(a.riskPctOfPortfolio).toBeLessThanOrEqual(10);
    expect(a.maxExposurePctOfPortfolio).toBeLessThan(100);
  });
  it("rejects negative / absurd / missing values", () => {
    const bad = (patch: Partial<RiskSettings>) => validateRiskSettings({ ...DEFAULT_RISK_SETTINGS, ...patch }).length > 0;
    expect(bad({ dailyTradeCap: -1 })).toBe(true);
    expect(bad({ dailyLossCapToman: Number.NaN })).toBe(true);
    expect(bad({ tradingDayTimeZone: "Mars/Olympus" })).toBe(true);
    expect(bad({ volumeMode: "MANUAL", manualVolume: null })).toBe(true);
    expect(bad({ profiles: { ...DEFAULT_PROFILES, BALANCED: { ...BAL, stopLossToman: -300_000 } } })).toBe(true);
    expect(bad({ profiles: { ...DEFAULT_PROFILES, BALANCED: { ...BAL, riskPctOfPortfolio: 50 } } })).toBe(true);
    expect(isRiskSettings({ profileId: "BALANCED" })).toBe(false);
    expect(isRiskSettings(null)).toBe(false);
  });
  it("time zone validation", () => {
    expect(isValidTimeZone("Asia/Tehran")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
  });
});

describe("computeVolume — all from PORTFOLIO value", () => {
  it("§10 mandatory example: total 999M, portfolio 1M, margin 2.3M ⇒ volume 1 rejected (auto and manual)", () => {
    const totalBalance = 999_000_000; // deliberately NOT an input of computeVolume
    void totalBalance;
    const a = computeVolume({ portfolioValue: 1_000_000, blockedAmount: 0, marginPerVolume: 2_300_000, remainingDailyLossToman: 1_000_000, profile: BAL, settings: auto });
    expect(a.ok).toBe(false);
    expect(a.volume).toBeNull();
    expect(a.limits?.PortfolioMarginLimit).toBe(0);
    expect(a.failures).toContain("VOLUME_ZERO");
    const m = computeVolume({ portfolioValue: 1_000_000, blockedAmount: 0, marginPerVolume: 2_300_000, remainingDailyLossToman: 1_000_000, profile: BAL, settings: { volumeMode: "MANUAL", manualVolume: 1, volumeStep: 1 } });
    expect(m.ok).toBe(false);
    expect(m.failures).toContain("MANUAL_EXCEEDS_LIMIT");
    // and the pre-existing margin check agrees
    expect(marginCheck({ portfolioValue: 1_000_000, blockedAmount: 0, marginPerVolume: 2_300_000, volume: 1 })).toEqual({ ok: false, reason: "INSUFFICIENT_PORTFOLIO" });
  });
  it("sizing has no total-balance input at all (type-level and runtime)", () => {
    const r = computeVolume({ portfolioValue: 1_000_000, blockedAmount: 0, marginPerVolume: 2_300_000, remainingDailyLossToman: 1e9, profile: { ...BAL, riskPctOfPortfolio: 10, maxVolume: 100, maxExposurePctOfPortfolio: 100 }, settings: auto, ...({ totalBalance: 999_000_000 } as object) });
    expect(r.volume).toBeNull();
  });
  it("volume is the minimum of the four limits and names the binding one", () => {
    // portfolio 100M, blocked 0, margin 2.3M; balanced: 1% / SL 300k ⇒ risk 3.33→3; margin 43; exposure 50% ⇒ 21, max 2 ⇒ 2; daily 1M/300k ⇒ 3
    const r = computeVolume({ portfolioValue: 100_000_000, blockedAmount: 0, marginPerVolume: 2_300_000, remainingDailyLossToman: 1_000_000, profile: BAL, settings: auto });
    expect(r.limits).toEqual({ RiskBasedVolume: 3, PortfolioMarginLimit: 43, MaxPositionLimit: 2, DailyRiskLimit: 3 });
    expect(r.volume).toBe(2);
    expect(r.binding).toBe("MaxPositionLimit");
    expect(r.usableCapitalToman).toBe(100_000_000);
  });
  it("volume scales with portfolio (proportional limit)", () => {
    const v = (pv: number) => computeVolume({ portfolioValue: pv, blockedAmount: 0, marginPerVolume: 2_300_000, remainingDailyLossToman: 1e12, profile: { ...BAL, maxVolume: 100, maxExposurePctOfPortfolio: 100 }, settings: auto }).volume;
    expect(v(30_000_000)).toBe(1); // risk 300k/300k = 1
    expect(v(60_000_000)).toBe(2);
    expect(v(90_000_000)).toBe(3);
    expect(v(10_000_000)).toBeNull(); // risk-based 0.33 → 0
  });
  it("blocked amount reduces usable capital and exposure headroom", () => {
    const r = computeVolume({ portfolioValue: 5_000_000, blockedAmount: 2_300_000, marginPerVolume: 2_300_000, remainingDailyLossToman: 1e9, profile: { ...BAL, riskPctOfPortfolio: 10, maxVolume: 10, maxExposurePctOfPortfolio: 100 }, settings: auto });
    expect(r.limits?.PortfolioMarginLimit).toBe(1);
    expect(r.usableCapitalToman).toBe(2_700_000);
  });
  it("daily risk limit binds after losses", () => {
    const r = computeVolume({ portfolioValue: 100_000_000, blockedAmount: 0, marginPerVolume: 2_300_000, remainingDailyLossToman: 250_000, profile: BAL, settings: auto });
    expect(r.limits?.DailyRiskLimit).toBe(0);
    expect(r.ok).toBe(false);
    expect(r.binding).toBe("DailyRiskLimit");
  });
  it("unknown margin / portfolio / blocked / daily ⇒ no volume (never a default)", () => {
    const base = { portfolioValue: 100_000_000, blockedAmount: 0, marginPerVolume: 2_300_000, remainingDailyLossToman: 1e6, profile: BAL, settings: auto };
    expect(computeVolume({ ...base, marginPerVolume: null }).failures).toEqual(["MARGIN_UNKNOWN"]);
    expect(computeVolume({ ...base, marginPerVolume: 0 }).failures).toEqual(["MARGIN_UNKNOWN"]);
    expect(computeVolume({ ...base, portfolioValue: null }).failures).toEqual(["PORTFOLIO_UNKNOWN"]);
    expect(computeVolume({ ...base, portfolioValue: -5 }).failures).toEqual(["PORTFOLIO_UNKNOWN"]);
    expect(computeVolume({ ...base, blockedAmount: Number.NaN }).failures).toEqual(["BLOCKED_UNKNOWN"]);
    expect(computeVolume({ ...base, remainingDailyLossToman: null }).failures).toEqual(["DAILY_STATE_UNKNOWN"]);
    for (const r of [computeVolume({ ...base, marginPerVolume: null }), computeVolume({ ...base, portfolioValue: null })]) expect(r.volume).toBeNull();
  });
  it("manual volume: accepted within limit, rejected off-step or above (never silently reduced)", () => {
    const base = { portfolioValue: 100_000_000, blockedAmount: 0, marginPerVolume: 2_300_000, remainingDailyLossToman: 1e6, profile: BAL };
    expect(computeVolume({ ...base, settings: { volumeMode: "MANUAL", manualVolume: 1, volumeStep: 1 } }).volume).toBe(1);
    expect(computeVolume({ ...base, settings: { volumeMode: "MANUAL", manualVolume: 1.5, volumeStep: 1 } }).failures).toContain("MANUAL_OFF_STEP");
    expect(computeVolume({ ...base, settings: { volumeMode: "MANUAL", manualVolume: 1.5, volumeStep: 0.5 } }).volume).toBe(1.5);
    const over = computeVolume({ ...base, settings: { volumeMode: "MANUAL", manualVolume: 3, volumeStep: 1 } });
    expect(over.volume).toBeNull();
    expect(over.failures).toEqual(["MANUAL_EXCEEDS_LIMIT"]);
  });
  it("floorStep handles negatives, NaN and half steps", () => {
    expect(floorStep(-3, 1)).toBe(0);
    expect(floorStep(Number.NaN, 1)).toBe(0);
    expect(floorStep(1.99, 0.5)).toBe(1.5);
    expect(floorStep(2, 1)).toBe(2);
    expect(floorStep(0.3 / 0.1, 1)).toBe(3);
  });
});

describe("TP/SL vs round-trip cost (§9)", () => {
  it("default balanced: SL 300,000 vs cost 276,000 is THIN (flagged unsafe) but above cost", () => {
    const c = checkTpSl(BAL, 12, 23_000, null);
    expect(c.costTomanPerVolume).toBe(276_000);
    expect(c.safetyTomanPerVolume).toBe(92_000);
    expect(c.issues).toContain("SL_THIN");
    expect(c.status).toBe("THIN");
    expect(c.entryAllowed).toBe(true);
  });
  it("SL or TP not above cost ⇒ BLOCKED", () => {
    expect(checkTpSl({ ...BAL, stopLossToman: 276_000 }, 12, 23_000, null)).toMatchObject({ status: "BLOCKED", entryAllowed: false });
    expect(checkTpSl({ ...BAL, takeProfitToman: 200_000 }, 12, 23_000, null).issues).toContain("TP_NOT_ABOVE_COST");
  });
  it("a larger displayed spread can turn an OK profile into BLOCKED", () => {
    expect(checkTpSl(DEFAULT_PROFILES.CONSERVATIVE, 12, 23_000, null).status).toBe("OK");
    expect(checkTpSl(DEFAULT_PROFILES.CONSERVATIVE, 20, 23_000, null).status).toBe("BLOCKED");
  });
  it("explicit override is independent, exact and invalidated by changed values or higher cost", () => {
    const p = { ...BAL, stopLossToman: 250_000 };
    const ov = { profileId: "BALANCED" as const, takeProfitToman: 500_000, stopLossToman: 250_000, costLinesAtAck: 12, acknowledgedAtUtcMs: 1 };
    expect(checkTpSl(p, 12, 23_000, ov)).toMatchObject({ status: "OVERRIDDEN", entryAllowed: true });
    expect(checkTpSl({ ...p, stopLossToman: 240_000 }, 12, 23_000, ov).entryAllowed).toBe(false);
    expect(checkTpSl(p, 13, 23_000, ov).entryAllowed).toBe(false);
    expect(checkTpSl({ ...p, id: "AGGRESSIVE" }, 12, 23_000, ov).entryAllowed).toBe(false);
  });
  it("every default profile clears the cost (not BLOCKED) at 12 lines", () => {
    for (const id of PROFILE_IDS) expect(checkTpSl(DEFAULT_PROFILES[id], 12, 23_000, null).entryAllowed).toBe(true);
  });
});

describe("daily ledger (§11)", () => {
  const S = { ...DEFAULT_RISK_SETTINGS, dailyTradeCap: 2, dailyLossCapToman: 500_000, cooldownMs: 60_000 };
  // 2026-12-23 20:00 UTC = 23:30 Tehran; +1h = 00:30 Tehran on 12-24
  const T0 = Date.UTC(2026, 11, 23, 20, 0, 0);

  it("trading day in the configured zone (Tehran vs UTC differ near midnight)", () => {
    expect(tradingDayOf(T0, "Asia/Tehran")).toBe("2026-12-23");
    expect(tradingDayOf(T0 + 3600_000, "Asia/Tehran")).toBe("2026-12-24");
    expect(tradingDayOf(T0 + 3600_000, "UTC")).toBe("2026-12-23");
    expect(tradingDayOf(T0, "Bad/Zone")).toBeNull();
  });
  it("rollover resets counters only when the date advances, archiving the day", () => {
    let l = rollover(EMPTY_LEDGER, T0, "Asia/Tehran");
    l = reserveDemoExecution(l);
    l = recordClosedTrade(l, -120_000, T0);
    l = rollover(l, T0 + 10 * 60_000, "Asia/Tehran");
    expect(l.demoExecutions).toBe(1);
    l = rollover(l, T0 + 3600_000, "Asia/Tehran");
    expect(l.tradingDay).toBe("2026-12-24");
    expect(l.demoExecutions).toBe(0);
    expect(l.realizedActualPnlToman).toBe(0);
    expect(l.days).toHaveLength(1);
    expect(l.days[0]).toMatchObject({ day: "2026-12-23", demoExecutions: 1, realizedActualPnlToman: -120_000, endedBy: "ROLLOVER" });
  });
  it("clock moving backwards never resets and blocks entries", () => {
    let l = rollover(EMPTY_LEDGER, T0 + 3600_000, "Asia/Tehran");
    l = reserveDemoExecution(reserveDemoExecution(l));
    l = rollover(l, T0 - 24 * 3600_000, "Asia/Tehran");
    expect(l.demoExecutions).toBe(2);
    expect(l.clockAnomaly).toBe(true);
    expect(dailyBlocks(l, S, T0 - 24 * 3600_000)).toContain("CLOCK_ANOMALY");
    l = rollover(l, T0 + 3600_000 + 1000, "Asia/Tehran");
    expect(l.clockAnomaly).toBe(false);
  });
  it("trade cap counts REAL demo executions only; dry run has its own counter", () => {
    let l = rollover(EMPTY_LEDGER, T0, "Asia/Tehran");
    for (let i = 0; i < 50; i++) l = recordDryRunEntry(l);
    expect(l.dryRunEntries).toBe(50);
    expect(l.demoExecutions).toBe(0);
    expect(dailyBlocks(l, S, T0)).toEqual([]);
    l = reserveDemoExecution(reserveDemoExecution(l));
    expect(dailyBlocks(l, S, T0)).toContain("DAILY_TRADE_CAP");
    l = releaseDemoExecution(l);
    expect(dailyBlocks(l, S, T0)).not.toContain("DAILY_TRADE_CAP");
    expect(releaseDemoExecution(releaseDemoExecution(releaseDemoExecution(l))).demoExecutions).toBe(0);
  });
  it("daily loss cap on actual portfolio PnL; profits do not raise the cap above configured", () => {
    let l = rollover(EMPTY_LEDGER, T0, "Asia/Tehran");
    l = recordClosedTrade(l, 400_000, T0 - 3600_000);
    expect(remainingDailyLossToman(l, S)).toBe(500_000);
    l = recordClosedTrade(l, -950_000, T0 - 3600_000);
    expect(remainingDailyLossToman(l, S)).toBe(0);
    expect(dailyBlocks(l, S, T0)).toContain("DAILY_LOSS_CAP");
  });
  it("unknown actual PnL blocks entries until a user reset; cooldown after exit", () => {
    let l = rollover(EMPTY_LEDGER, T0, "Asia/Tehran");
    l = recordClosedTrade(l, null, T0);
    expect(dailyBlocks(l, S, T0 + 1000)).toEqual(expect.arrayContaining(["DAILY_PNL_UNKNOWN", "COOLDOWN"]));
    expect(dailyBlocks(l, S, T0 + 61_000)).toEqual(["DAILY_PNL_UNKNOWN"]);
    l = userReset(l, T0 + 62_000);
    expect(dailyBlocks(l, S, T0 + 62_000)).toEqual([]);
  });
  it("user reset zeroes counters, keeps history, logs the reset, keeps cooldown", () => {
    let l = rollover(EMPTY_LEDGER, T0, "Asia/Tehran");
    l = recordClosedTrade(reserveDemoExecution(reserveDemoExecution(l)), -100_000, T0);
    l = recordDryRunEntry(l);
    const r = userReset(l, T0 + 1);
    expect(r).toMatchObject({ demoExecutions: 0, dryRunEntries: 0, realizedActualPnlToman: 0, lastExitAtUtcMs: T0 });
    expect(r.resets).toEqual([{ atUtcMs: T0 + 1, day: "2026-12-23", previous: { demoExecutions: 2, dryRunEntries: 1, realizedActualPnlToman: -100_000, unknownPnlTrades: 0 } }]);
    expect(r.days.at(-1)).toMatchObject({ endedBy: "USER_RESET", demoExecutions: 2 });
    expect(dailyBlocks(r, S, T0 + 2)).toEqual(["COOLDOWN"]);
  });
  it("invalid zone ⇒ DAY_UNKNOWN; ledger survives JSON round trip (refresh)", () => {
    const l = rollover(EMPTY_LEDGER, T0, "Asia/Tehran");
    expect(dailyBlocks(l, { ...S, tradingDayTimeZone: "Bad/Zone" }, T0)).toContain("DAY_UNKNOWN");
    expect(dailyBlocks(EMPTY_LEDGER, S, T0)).toContain("DAY_UNKNOWN");
    const back = JSON.parse(JSON.stringify(reserveDemoExecution(l))) as unknown;
    expect(isDailyLedger(back)).toBe(true);
    expect((back as { demoExecutions: number }).demoExecutions).toBe(1);
    expect(isDailyLedger({ ...l, demoExecutions: "1" })).toBe(false);
  });
  it("changing the trading-day zone re-anchors the day but never resets the caps", () => {
    let l = rollover(EMPTY_LEDGER, T0 + 3600_000, "Asia/Tehran"); // 12-24 Tehran
    l = reserveDemoExecution(l);
    l = rollover(l, T0 + 3600_000, "UTC"); // 12-23 UTC
    expect(l.tradingDay).toBe("2026-12-23");
    expect(l.clockAnomaly).toBe(false);
    expect(l.demoExecutions).toBe(1);
    l = rollover(l, Date.UTC(2026, 11, 24, 0, 0, 1), "UTC");
    expect(l.tradingDay).toBe("2026-12-24");
    expect(l.demoExecutions).toBe(0);
    expect(l.days.at(-1)?.demoExecutions).toBe(1);
  });
});
