import type { FieldStatus, Freshness } from "../market-data/types";

/**
 * Read-only phase halt evaluation (spec §21). Pure: given the observed conditions, returns
 * every reason that forbids new entries. An empty list does NOT authorize trading in this
 * phase — Phase 1 has no trading path at all; this only drives the "HALTED" display/state.
 */
export type HaltReason =
  | "URL_NOT_ALLOWED"
  | "DEMO_NOT_VERIFIED"
  | "PRICE_NOT_CALIBRATED"
  | "PRICE_DASH"
  | "PRICE_INVALID"
  | "PRICE_MISSING"
  | "ACCOUNT_UNREADABLE"
  | "OUNCE_STALE"
  | "OUNCE_UNKNOWN_TIME"
  | "OUNCE_FUTURE_TIME"
  | "PRICE_FEED_SILENT"
  | "STORAGE_ERROR"
  | "EMERGENCY_STOP";

export interface HaltInputs {
  readonly urlOk: boolean;
  readonly demoVerified: boolean;
  readonly priceStatus: FieldStatus;
  /** Statuses of portfolio value / blocked amount / margin. */
  readonly accountStatuses: readonly FieldStatus[];
  readonly ounceFreshness: Freshness;
  /** ms since the price element was last confirmed present and valid. */
  readonly msSincePriceSeen: number | null;
  readonly priceSilenceLimitMs: number;
  readonly storageOk: boolean;
  readonly emergencyStop: boolean;
}

export function evaluateHalt(i: HaltInputs): HaltReason[] {
  const r: HaltReason[] = [];
  if (i.emergencyStop) r.push("EMERGENCY_STOP");
  if (!i.urlOk) r.push("URL_NOT_ALLOWED");
  if (!i.demoVerified) r.push("DEMO_NOT_VERIFIED");
  switch (i.priceStatus) {
    case "OK":
      break;
    case "NOT_CALIBRATED":
      r.push("PRICE_NOT_CALIBRATED");
      break;
    case "DASH":
      r.push("PRICE_DASH");
      break;
    case "MISSING":
      r.push("PRICE_MISSING");
      break;
    default:
      r.push("PRICE_INVALID");
  }
  if (i.accountStatuses.length === 0 || i.accountStatuses.some((s) => s !== "OK")) r.push("ACCOUNT_UNREADABLE");
  if (i.ounceFreshness === "STALE") r.push("OUNCE_STALE");
  if (i.ounceFreshness === "UNKNOWN") r.push("OUNCE_UNKNOWN_TIME");
  if (i.ounceFreshness === "FUTURE") r.push("OUNCE_FUTURE_TIME");
  if (i.msSincePriceSeen === null || i.msSincePriceSeen > i.priceSilenceLimitMs) r.push("PRICE_FEED_SILENT");
  if (!i.storageOk) r.push("STORAGE_ERROR");
  return r;
}

export const HALT_REASON_FA: Readonly<Record<HaltReason, string>> = {
  URL_NOT_ALLOWED: "مسیر صفحه مجاز نیست (فقط /market/demo/mazaneh)",
  DEMO_NOT_VERIFIED: "نشانهٔ دمو در DOM سایت تأیید نشد",
  PRICE_NOT_CALIBRATED: "عنصر قیمت مظنه کالیبره نشده است",
  PRICE_DASH: "قیمت مظنه خط تیره است",
  PRICE_INVALID: "قیمت مظنه نامعتبر یا مبهم است",
  PRICE_MISSING: "عنصر قیمت مظنه پیدا نشد",
  ACCOUNT_UNREADABLE: "اطلاعات حساب (پرتفو/مسدود/وجه تضمین) قابل‌خواندن نیست",
  OUNCE_STALE: "قیمت اونس کهنه است",
  OUNCE_UNKNOWN_TIME: "زمان انتشار اونس نامشخص است",
  OUNCE_FUTURE_TIME: "زمان انتشار اونس در آینده است (اختلاف ساعت)",
  PRICE_FEED_SILENT: "قیمت مظنه مدتی است تأیید نشده (قطع احتمالی)",
  STORAGE_ERROR: "خطای ذخیره‌سازی",
  EMERGENCY_STOP: "توقف اضطراری فعال است",
};
