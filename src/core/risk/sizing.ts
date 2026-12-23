/**
 * Volume sizing and TP/SL-vs-cost check (spec §9, §10). Pure.
 *
 *   RiskBasedVolume      = floor_step( PortfolioValue × risk% / StopLoss(vol 1) )
 *   PortfolioMarginLimit = floor_step( (PortfolioValue − Blocked) / MarginPerVolume )
 *   MaxPositionLimit     = min( profile.maxVolume, floor_step( (PortfolioValue × exposure% − Blocked) / MarginPerVolume ) )
 *   DailyRiskLimit       = floor_step( RemainingDailyLoss / StopLoss(vol 1) )
 *   AutoVolume           = min( all four )
 *
 * Every input is the PORTFOLIO value read from the page, never the total balance. Unknown
 * portfolio / blocked / margin ⇒ no volume at all (never a default or a zero that could be
 * mistaken for a valid size). A MANUAL volume is never silently reduced: if it exceeds the auto
 * limit or is off-step it is REJECTED.
 */
import type { RiskProfile, RiskSettings, TpSlOverride } from "./profiles";

export function floorStep(x: number, step: number): number {
  if (!Number.isFinite(x) || x <= 0) return 0;
  return Math.floor(x / step + 1e-9) * step;
}

export type SizingFailure =
  | "PORTFOLIO_UNKNOWN"
  | "BLOCKED_UNKNOWN"
  | "MARGIN_UNKNOWN"
  | "DAILY_STATE_UNKNOWN"
  | "INVALID_SETTINGS"
  | "VOLUME_ZERO"
  | "MANUAL_VOLUME_MISSING"
  | "MANUAL_OFF_STEP"
  | "MANUAL_EXCEEDS_LIMIT";

export const SIZING_FA: Readonly<Record<SizingFailure, string>> = {
  PORTFOLIO_UNKNOWN: "ارزش پرتفو نامشخص است",
  BLOCKED_UNKNOWN: "مبلغ مسدود نامشخص است",
  MARGIN_UNKNOWN: "وجه تضمین نامشخص است",
  DAILY_STATE_UNKNOWN: "وضعیت ریسک روزانه نامشخص است",
  INVALID_SETTINGS: "تنظیمات ریسک نامعتبر است",
  VOLUME_ZERO: "با محدودیت‌های فعلی هیچ حجمی مجاز نیست",
  MANUAL_VOLUME_MISSING: "حجم دستی تعیین نشده است",
  MANUAL_OFF_STEP: "حجم دستی با گام حجم صفحه سازگار نیست",
  MANUAL_EXCEEDS_LIMIT: "حجم دستی از حجم مجاز بیشتر است",
};

export type LimitName = "RiskBasedVolume" | "PortfolioMarginLimit" | "MaxPositionLimit" | "DailyRiskLimit";

export interface SizingInputs {
  readonly portfolioValue: number | null;
  readonly blockedAmount: number | null;
  readonly marginPerVolume: number | null;
  /** Loss still allowed today (toman, ≥ 0), from the daily ledger. null = unknown. */
  readonly remainingDailyLossToman: number | null;
  readonly profile: RiskProfile;
  readonly settings: Pick<RiskSettings, "volumeMode" | "manualVolume" | "volumeStep">;
}

export interface SizingResult {
  readonly ok: boolean;
  /** Volume to use (auto or validated manual); null whenever ok is false. */
  readonly volume: number | null;
  readonly limits: Readonly<Record<LimitName, number>> | null;
  readonly autoVolume: number | null;
  readonly binding: LimitName | null;
  readonly failures: readonly SizingFailure[];
  readonly usableCapitalToman: number | null;
}

const known = (v: number | null, allowZero = true): v is number => v !== null && Number.isFinite(v) && (allowZero ? v >= 0 : v > 0);

export function computeVolume(i: SizingInputs): SizingResult {
  const failures: SizingFailure[] = [];
  if (!known(i.portfolioValue)) failures.push("PORTFOLIO_UNKNOWN");
  if (!known(i.blockedAmount)) failures.push("BLOCKED_UNKNOWN");
  if (!known(i.marginPerVolume, false)) failures.push("MARGIN_UNKNOWN");
  if (!known(i.remainingDailyLossToman)) failures.push("DAILY_STATE_UNKNOWN");
  const p = i.profile;
  const step = i.settings.volumeStep;
  if (!(p.stopLossToman > 0) || !(step > 0)) failures.push("INVALID_SETTINGS");
  if (failures.length) return { ok: false, volume: null, limits: null, autoVolume: null, binding: null, failures, usableCapitalToman: null };

  const pv = i.portfolioValue as number;
  const bl = i.blockedAmount as number;
  const mg = i.marginPerVolume as number;
  const usable = Math.max(0, pv - bl);
  const limits: Record<LimitName, number> = {
    RiskBasedVolume: floorStep((pv * p.riskPctOfPortfolio) / 100 / p.stopLossToman, step),
    PortfolioMarginLimit: floorStep(usable / mg, step),
    MaxPositionLimit: Math.min(floorStep(p.maxVolume, step), floorStep(((pv * p.maxExposurePctOfPortfolio) / 100 - bl) / mg, step)),
    DailyRiskLimit: floorStep((i.remainingDailyLossToman as number) / p.stopLossToman, step),
  };
  let binding: LimitName = "RiskBasedVolume";
  for (const k of Object.keys(limits) as LimitName[]) if (limits[k] < limits[binding]) binding = k;
  const auto = limits[binding];

  if (i.settings.volumeMode === "MANUAL") {
    const m = i.settings.manualVolume;
    if (m === null || !Number.isFinite(m) || m <= 0) failures.push("MANUAL_VOLUME_MISSING");
    else {
      if (Math.abs(m / step - Math.round(m / step)) > 1e-9) failures.push("MANUAL_OFF_STEP");
      if (m > auto + 1e-9) failures.push("MANUAL_EXCEEDS_LIMIT");
    }
    if (auto <= 0) failures.push("VOLUME_ZERO");
    const ok = failures.length === 0;
    return { ok, volume: ok ? m : null, limits, autoVolume: auto, binding, failures, usableCapitalToman: usable };
  }
  if (auto <= 0) return { ok: false, volume: null, limits, autoVolume: 0, binding, failures: ["VOLUME_ZERO"], usableCapitalToman: usable };
  return { ok: true, volume: auto, limits, autoVolume: auto, binding, failures: [], usableCapitalToman: usable };
}

// ───────────────────────── TP / SL vs round-trip cost ─────────────────────────

export type TpSlIssue = "TP_NOT_ABOVE_COST" | "SL_NOT_ABOVE_COST" | "TP_THIN" | "SL_THIN";
export const TPSL_FA: Readonly<Record<TpSlIssue, string>> = {
  TP_NOT_ABOVE_COST: "حد سود از هزینهٔ رفت‌وبرگشت بیشتر نیست — ورود ممنوع",
  SL_NOT_ABOVE_COST: "حد ضرر از هزینهٔ رفت‌وبرگشت بیشتر نیست (حد ضرر خالص بلافاصله پس از ورود فعال می‌شود) — ورود ممنوع",
  TP_THIN: "حد سود کمتر از هزینه + حاشیهٔ اطمینان است (هشدار)",
  SL_THIN: "حد ضرر کمتر از هزینه + حاشیهٔ اطمینان است؛ نوسان عادی آن را فعال می‌کند (هشدار، ناامن)",
};

export interface TpSlCheck {
  readonly status: "OK" | "THIN" | "BLOCKED" | "OVERRIDDEN";
  readonly entryAllowed: boolean;
  readonly costTomanPerVolume: number;
  readonly safetyTomanPerVolume: number;
  readonly issues: readonly TpSlIssue[];
}

/**
 * Limits are on NET PnL. At the moment of entry the net PnL is already −cost, so an SL whose
 * size does not exceed the cost fires immediately and a TP that does not exceed the cost can
 * never be a profit. Both are BLOCKED (spec §9) unless an explicit, independent override was
 * acknowledged for exactly these values and a cost not higher than the current one.
 * Above cost but below cost + safety margin is THIN: a visible warning (owner decides).
 */
export function checkTpSl(p: RiskProfile, costLines: number, tomanPerLinePerVolume: number, override: TpSlOverride | null): TpSlCheck {
  const cost = costLines * tomanPerLinePerVolume;
  const safety = p.safetyMarginLines * tomanPerLinePerVolume;
  const issues: TpSlIssue[] = [];
  if (!(p.takeProfitToman > cost)) issues.push("TP_NOT_ABOVE_COST");
  else if (p.takeProfitToman < cost + safety) issues.push("TP_THIN");
  if (!(p.stopLossToman > cost)) issues.push("SL_NOT_ABOVE_COST");
  else if (p.stopLossToman < cost + safety) issues.push("SL_THIN");
  const blocked = issues.includes("TP_NOT_ABOVE_COST") || issues.includes("SL_NOT_ABOVE_COST");
  if (!Number.isFinite(cost) || cost < 0) return { status: "BLOCKED", entryAllowed: false, costTomanPerVolume: cost, safetyTomanPerVolume: safety, issues };
  if (blocked) {
    const ov =
      override !== null &&
      override.profileId === p.id &&
      override.takeProfitToman === p.takeProfitToman &&
      override.stopLossToman === p.stopLossToman &&
      override.costLinesAtAck >= costLines;
    return { status: ov ? "OVERRIDDEN" : "BLOCKED", entryAllowed: ov, costTomanPerVolume: cost, safetyTomanPerVolume: safety, issues };
  }
  return { status: issues.length ? "THIN" : "OK", entryAllowed: true, costTomanPerVolume: cost, safetyTomanPerVolume: safety, issues };
}
