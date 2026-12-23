/**
 * Risk profiles and risk settings (spec §9, §10). Pure and validated.
 *
 * Units: money in TOMAN; TP/SL/min-net-edge are NET amounts for VOLUME 1 and scale linearly with
 * volume. Every percentage is of the PORTFOLIO VALUE («ارزش پرتفو»), never of the total balance
 * («موجودی کل») — spec §10: a 999,000,000 total balance with a 1,000,000 portfolio is a
 * 1,000,000 account for every risk decision.
 *
 * The three profiles differ in size and thresholds only. "Aggressive" never disables a control
 * (spec §10): every profile goes through the same sizing, TP/SL-vs-cost, daily and gate checks.
 *
 * DEFAULTS ARE TEST VALUES, NOT OPTIMAL OR PROFITABLE ONES (spec §9). The balanced profile keeps
 * the spec's initial TP 500,000 / SL 300,000. SL 300,000 is only 24,000 above the 12-line
 * round-trip cost (276,000) and below cost + 4-line safety margin (368,000): the TP/SL check
 * reports it as THIN (warning). Proposed safer values are documented in PHASE_5_RISK.md; the
 * owner decides.
 */
export type ProfileId = "CONSERVATIVE" | "BALANCED" | "AGGRESSIVE";
export const PROFILE_IDS: readonly ProfileId[] = ["CONSERVATIVE", "BALANCED", "AGGRESSIVE"];

export interface RiskProfile {
  readonly id: ProfileId;
  /** Max loss per trade (at SL) as a percent of portfolio value. */
  readonly riskPctOfPortfolio: number;
  /** Hard cap on volume regardless of capital. */
  readonly maxVolume: number;
  /** Net take-profit for volume 1, toman. */
  readonly takeProfitToman: number;
  /** Net stop-loss for volume 1, toman (positive number = loss size). */
  readonly stopLossToman: number;
  /** Minimum expected NET edge for volume 1, toman. */
  readonly minNetEdgeToman: number;
  /** Safety margin above cost, lines. */
  readonly safetyMarginLines: number;
  /** (blocked + new margin) must stay ≤ this percent of portfolio value. */
  readonly maxExposurePctOfPortfolio: number;
}

export const PROFILE_FA: Readonly<Record<ProfileId, string>> = { CONSERVATIVE: "محافظه‌کار", BALANCED: "متعادل", AGGRESSIVE: "تهاجمی" };

export const DEFAULT_PROFILES: Readonly<Record<ProfileId, RiskProfile>> = {
  CONSERVATIVE: {
    id: "CONSERVATIVE",
    riskPctOfPortfolio: 0.5,
    maxVolume: 1,
    takeProfitToman: 600_000,
    stopLossToman: 450_000,
    minNetEdgeToman: 184_000, // 8 lines × 23,000
    safetyMarginLines: 6,
    maxExposurePctOfPortfolio: 30,
  },
  BALANCED: {
    id: "BALANCED",
    riskPctOfPortfolio: 1,
    maxVolume: 2,
    takeProfitToman: 500_000, // spec §9 initial value
    stopLossToman: 300_000, // spec §9 initial value — THIN vs cost (flagged, owner decides)
    minNetEdgeToman: 92_000, // 4 lines
    safetyMarginLines: 4,
    maxExposurePctOfPortfolio: 50,
  },
  AGGRESSIVE: {
    id: "AGGRESSIVE",
    riskPctOfPortfolio: 2,
    maxVolume: 5,
    takeProfitToman: 700_000,
    stopLossToman: 450_000,
    minNetEdgeToman: 92_000,
    safetyMarginLines: 4,
    maxExposurePctOfPortfolio: 70,
  },
};

/** Explicit, independent user acknowledgement that a TP/SL not exceeding cost may still be used. Valid only for the exact values it was given for. */
export interface TpSlOverride {
  readonly profileId: ProfileId;
  readonly takeProfitToman: number;
  readonly stopLossToman: number;
  readonly costLinesAtAck: number;
  readonly acknowledgedAtUtcMs: number;
}

export interface RiskSettings {
  readonly profileId: ProfileId;
  readonly profiles: Readonly<Record<ProfileId, RiskProfile>>;
  readonly volumeMode: "AUTO" | "MANUAL";
  readonly manualVolume: number | null;
  /** Volume granularity: 1 («یک واحدی») or 0.5 («نیم واحدی»). */
  readonly volumeStep: 1 | 0.5;
  readonly dailyTradeCap: number;
  /** Daily loss cap on ACTUAL portfolio PnL (toman, positive). */
  readonly dailyLossCapToman: number;
  readonly maxHoldMs: number;
  readonly cooldownMs: number;
  /** IANA zone of the trading day (spec §11). */
  readonly tradingDayTimeZone: string;
  /**
   * The page's «وجه تضمین» field is read as MARGIN PER VOLUME 1. That meaning has not been
   * confirmed on the real page; until the owner confirms it, no actuation is allowed (§4 cond. 5).
   */
  readonly marginIsPerUnitConfirmed: boolean;
  readonly tpSlOverride: TpSlOverride | null;
  /**
   * OWNER DECLARATION (USER_DECLARED, 2026-12-23): the owner states he holds written permission from
   * DaryaGold support for automation. The document has not been seen by the developers. The demo
   * click executor refuses to act unless the user ticks this box in the settings form; it is a
   * declaration recorded with the user's own action, not a verified fact.
   */
  readonly ownerPermissionDeclared: boolean;
  /**
   * What happens after a demo trade is confirmed closed (owner question still open). Default is the
   * safer choice: return to DRY_RUN (no further automatic entries until the user arms again).
   */
  readonly afterClose: "DRY_RUN" | "STAY_ARMED";
  /**
   * Whether the executor writes TP/SL into the SITE's «حد سود»/«حد ضرر» fields before the entry click.
   * OFF (default): the site fields are left untouched; TP/SL stay internal (net PnL, not guaranteed).
   * PRICE_LEVELS: writes entry ± distance as price levels — the field semantics are NOT confirmed by
   * the owner, so this mode is opt-in and documented as unverified.
   */
  readonly pageTpSlMode: "OFF" | "PRICE_LEVELS";
}

/** Settings keys added after 0.6.0: filled from the defaults when an older document is loaded (update without losing settings). */
export const SETTINGS_ADDED_IN_1_0 = ["ownerPermissionDeclared", "afterClose", "pageTpSlMode"] as const;

export const DEFAULT_RISK_SETTINGS: RiskSettings = {
  profileId: "BALANCED",
  profiles: DEFAULT_PROFILES,
  volumeMode: "AUTO",
  manualVolume: null,
  volumeStep: 1,
  dailyTradeCap: 10,
  dailyLossCapToman: 1_000_000,
  maxHoldMs: 10 * 60_000, // spec §9
  cooldownMs: 2 * 60_000,
  tradingDayTimeZone: "Asia/Tehran",
  marginIsPerUnitConfirmed: false,
  tpSlOverride: null,
  ownerPermissionDeclared: false,
  afterClose: "DRY_RUN",
  pageTpSlMode: "OFF",
};

/** Upgrades a persisted settings object from an older version: only MISSING new keys get their (safe) defaults; nothing present is changed. */
export function upgradeRiskSettings(x: unknown): unknown {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return x;
  const o = { ...(x as Record<string, unknown>) };
  for (const k of SETTINGS_ADDED_IN_1_0) if (!(k in o)) o[k] = DEFAULT_RISK_SETTINGS[k];
  return o;
}

export type SettingsError = string;

export function isValidTimeZone(tz: string): boolean {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(0);
    return true;
  } catch {
    return false;
  }
}

const finitePos = (v: unknown, allowZero = false): v is number => typeof v === "number" && Number.isFinite(v) && (allowZero ? v >= 0 : v > 0);

export function validateProfile(p: RiskProfile): SettingsError[] {
  const e: SettingsError[] = [];
  if (!PROFILE_IDS.includes(p.id)) e.push("profile.id");
  if (!finitePos(p.riskPctOfPortfolio) || p.riskPctOfPortfolio > 10) e.push(`${p.id}.riskPctOfPortfolio (0–10]`);
  if (!finitePos(p.maxVolume) || p.maxVolume > 100) e.push(`${p.id}.maxVolume (0–100]`);
  if (!finitePos(p.takeProfitToman) || p.takeProfitToman > 100_000_000) e.push(`${p.id}.takeProfitToman`);
  if (!finitePos(p.stopLossToman) || p.stopLossToman > 100_000_000) e.push(`${p.id}.stopLossToman`);
  if (!finitePos(p.minNetEdgeToman, true)) e.push(`${p.id}.minNetEdgeToman`);
  if (!finitePos(p.safetyMarginLines, true) || p.safetyMarginLines > 200) e.push(`${p.id}.safetyMarginLines`);
  if (!finitePos(p.maxExposurePctOfPortfolio) || p.maxExposurePctOfPortfolio > 100) e.push(`${p.id}.maxExposurePctOfPortfolio (0–100]`);
  return e;
}

export function validateRiskSettings(s: RiskSettings): SettingsError[] {
  const e: SettingsError[] = [];
  if (!PROFILE_IDS.includes(s.profileId)) e.push("profileId");
  for (const id of PROFILE_IDS) {
    const p = s.profiles?.[id];
    if (!p || p.id !== id) e.push(`profiles.${id}`);
    else e.push(...validateProfile(p));
  }
  if (s.volumeMode !== "AUTO" && s.volumeMode !== "MANUAL") e.push("volumeMode");
  if (s.volumeMode === "MANUAL" && !finitePos(s.manualVolume)) e.push("manualVolume");
  if (s.manualVolume !== null && (!finitePos(s.manualVolume) || s.manualVolume > 100)) e.push("manualVolume range");
  if (s.volumeStep !== 1 && s.volumeStep !== 0.5) e.push("volumeStep");
  if (!Number.isInteger(s.dailyTradeCap) || s.dailyTradeCap < 0 || s.dailyTradeCap > 500) e.push("dailyTradeCap");
  if (!finitePos(s.dailyLossCapToman, true)) e.push("dailyLossCapToman");
  if (!finitePos(s.maxHoldMs) || s.maxHoldMs > 24 * 3600_000) e.push("maxHoldMs");
  if (!finitePos(s.cooldownMs, true) || s.cooldownMs > 24 * 3600_000) e.push("cooldownMs");
  if (!isValidTimeZone(s.tradingDayTimeZone)) e.push("tradingDayTimeZone");
  if (typeof s.marginIsPerUnitConfirmed !== "boolean") e.push("marginIsPerUnitConfirmed");
  if (typeof s.ownerPermissionDeclared !== "boolean") e.push("ownerPermissionDeclared");
  if (s.afterClose !== "DRY_RUN" && s.afterClose !== "STAY_ARMED") e.push("afterClose");
  if (s.pageTpSlMode !== "OFF" && s.pageTpSlMode !== "PRICE_LEVELS") e.push("pageTpSlMode");
  return e;
}

export function isRiskSettings(x: unknown): x is RiskSettings {
  if (typeof x !== "object" || x === null) return false;
  try {
    return validateRiskSettings(x as RiskSettings).length === 0;
  } catch {
    return false;
  }
}

export function activeProfile(s: RiskSettings): RiskProfile {
  return s.profiles[s.profileId];
}
