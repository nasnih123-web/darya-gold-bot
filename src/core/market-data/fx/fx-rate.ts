/**
 * USD/IRR (and proxies) — typed rates (1.1 remediation spec §4). Pure.
 *
 * Rate types are NEVER conflated: an official (CBI), NIMA / exchange-centre, free-market cash, free-market
 * "farda" (tomorrow-settlement) and USDT-on-an-exchange rate are different series with different levels
 * and cadences. Two rates are comparable only if symbol, type, side and unit match. A model must declare
 * the one type it uses; nothing silently falls back to another type.
 *
 * Every rate carries: symbol + market, rate type, side, value, unit (and the value normalised to TOMAN),
 * source, publication timestamp (provider), receive timestamp (extension), freshness, quality and a
 * validation status. A missing publication time is a validation failure, never filled with receive time.
 */
import type { Freshness } from "../types";

export type FxRateType =
  | "OFFICIAL_CBI"
  | "NIMA_EXCHANGE_CENTER"
  | "FREE_MARKET_CASH"
  | "FREE_MARKET_FARDA"
  | "SARAFI_MELLI"
  | "USDT_EXCHANGE"
  | "UNKNOWN";

export const FX_TYPE_FA: Readonly<Record<FxRateType, string>> = {
  OFFICIAL_CBI: "نرخ رسمی بانک مرکزی",
  NIMA_EXCHANGE_CENTER: "نیما / مرکز مبادله",
  FREE_MARKET_CASH: "بازار آزاد (نقدی)",
  FREE_MARKET_FARDA: "بازار آزاد (فردایی)",
  SARAFI_MELLI: "صرافی ملی",
  USDT_EXCHANGE: "تتر (USDT) در صرافی رمزارز — نرخ دلار نیست",
  UNKNOWN: "نوع نامشخص",
};

export type FxSide = "BUY" | "SELL" | "MID" | "LAST_TRADE";
export type FxUnit = "TOMAN" | "RIAL";
export type FxQuality = "UNVERIFIED" | "OK" | "DEGRADED";

export type FxValidation =
  | "VALID"
  | "STALE"
  | "MISSING_TIMESTAMP"
  | "FUTURE_TIMESTAMP"
  | "OUT_OF_BAND"
  | "TYPE_NOT_ALLOWED"
  | "UNKNOWN_TYPE"
  | "INVALID_VALUE";

export const FX_VALIDATION_FA: Readonly<Record<FxValidation, string>> = {
  VALID: "معتبر",
  STALE: "کهنه",
  MISSING_TIMESTAMP: "زمان انتشار ندارد",
  FUTURE_TIMESTAMP: "زمان انتشار در آینده (خطای ساعت)",
  OUT_OF_BAND: "خارج از بازهٔ معقول",
  TYPE_NOT_ALLOWED: "نوع نرخ با نوع انتخاب‌شده برای مدل یکی نیست",
  UNKNOWN_TYPE: "نوع نرخ نامشخص است",
  INVALID_VALUE: "مقدار نامعتبر",
};

export interface FxRate {
  readonly symbol: "USD/IRR" | "USDT/IRR";
  /** Human description of the market, e.g. "Tehran free market", "Wallex USDTTMN". */
  readonly market: string;
  readonly rateType: FxRateType;
  readonly side: FxSide;
  readonly value: number;
  readonly unit: FxUnit;
  readonly sourceId: string;
  readonly publishedAtUtcMs: number | null;
  readonly receivedAtUtcMs: number;
}

export interface ValidatedFx extends FxRate {
  readonly valueToman: number;
  readonly freshness: Freshness;
  readonly ageMs: number | null;
  readonly quality: FxQuality;
  readonly validation: FxValidation;
  readonly validationFa: string;
}

export interface FxValidationConfig {
  /** The one rate type the model uses (null ⇒ no FX type chosen ⇒ every rate is TYPE_NOT_ALLOWED). */
  readonly modelRateType: FxRateType | null;
  readonly modelSide: FxSide | null;
  /** Max age by publication time before the rate is STALE. */
  readonly maxAgeMs: number;
  readonly freshMs: number;
  readonly futureToleranceMs: number;
  /** Plausibility band in TOMAN per USD (sanity, not a forecast). */
  readonly bandToman: readonly [number, number];
}

export const DEFAULT_FX_VALIDATION: FxValidationConfig = {
  modelRateType: null,
  modelSide: null,
  maxAgeMs: 5 * 60_000,
  freshMs: 90_000,
  futureToleranceMs: 5_000,
  bandToman: [10_000, 10_000_000],
};

export const toToman = (value: number, unit: FxUnit): number => (unit === "RIAL" ? value / 10 : value);

export function validateFx(r: FxRate, nowUtcMs: number, cfg: FxValidationConfig = DEFAULT_FX_VALIDATION, quality: FxQuality = "UNVERIFIED"): ValidatedFx {
  const valueToman = toToman(r.value, r.unit);
  const age = r.publishedAtUtcMs === null ? null : nowUtcMs - r.publishedAtUtcMs;
  let validation: FxValidation = "VALID";
  let freshness: Freshness = "UNKNOWN";
  if (!Number.isFinite(r.value) || r.value <= 0) validation = "INVALID_VALUE";
  else if (r.rateType === "UNKNOWN") validation = "UNKNOWN_TYPE";
  else if (cfg.modelRateType === null || r.rateType !== cfg.modelRateType || (cfg.modelSide !== null && r.side !== cfg.modelSide)) validation = "TYPE_NOT_ALLOWED";
  else if (valueToman < cfg.bandToman[0] || valueToman > cfg.bandToman[1]) validation = "OUT_OF_BAND";
  else if (age === null) validation = "MISSING_TIMESTAMP";
  else if (age < -cfg.futureToleranceMs) validation = "FUTURE_TIMESTAMP";
  else if (age > cfg.maxAgeMs) validation = "STALE";
  if (age !== null) freshness = age < -cfg.futureToleranceMs ? "FUTURE" : age <= cfg.freshMs ? "FRESH" : age <= cfg.maxAgeMs ? "AGING" : "STALE";
  return { ...r, valueToman, freshness, ageMs: age, quality, validation, validationFa: FX_VALIDATION_FA[validation] };
}

/** Same series ⇔ same symbol, type, side, unit and source (rates of different types are never compared). */
export function sameSeries(a: FxRate, b: FxRate): boolean {
  return a.symbol === b.symbol && a.rateType === b.rateType && a.side === b.side && a.unit === b.unit && a.sourceId === b.sourceId;
}
