/**
 * BUILD-LEVEL locks of the trade copier (1.3.0-dev).
 *
 * DEMO mazaneh (the only market this build can act on):
 *   follower clicks need the existing operational lock to be open (permission/WRITTEN_PERMISSION.json,
 *   see operational-lock.ts) AND that record's scope must say `copyTradingOwnAccounts: true` — copying
 *   trades between two accounts is a different activity from the latency bot and may itself be against
 *   the site's terms (multi-accounting). The E2E build opens it only on the local FIXTURE page.
 *
 * REAL market («معاملات تعهدی») — an adapter SLOT only, LOCKED. This build contains no selector, URL or
 * reader for the real market page (its DOM was never observed; nothing is guessed). The lock lists what
 * a future build would need, all three embedded at build time from permission/:
 *   (a) REAL_COPIER_PERMISSION.json — written permission whose scope explicitly includes the REAL market
 *       AND copy trading across the owner's two accounts;
 *   (b) REAL_PAGE_CALIBRATION.json  — the owner's calibration export made on the real page;
 *   (c) COPIER_DEMO_CYCLES.json     — ≥ MIN_DEMO_CYCLES successful (open AND close confirmed) demo copy
 *       cycles exported from the follower popup (label DEMO, never FIXTURE).
 * Even with all three present, REAL_ADAPTER_IMPLEMENTED is false in this build ⇒ still LOCKED: a reviewed
 * new build has to add the real-page adapter from the owner's calibration first.
 */
import { evaluateLock, type LockStatus } from "../execution/operational-lock";

declare const __DG_REAL_COPIER_RECORD__: string | undefined;
declare const __DG_REAL_PAGE_CALIBRATION__: string | undefined;
declare const __DG_COPIER_DEMO_CYCLES__: string | undefined;

export const REAL_ADAPTER_IMPLEMENTED = false as const;
export const MIN_DEMO_CYCLES = 20;
export const REAL_COPIER_SCHEMA = "dg-real-copier-permission/1";
export const DEMO_CYCLES_SCHEMA = "dg-copier-demo-cycles/1";
export const REAL_CALIBRATION_SCHEMA = "dg-real-page-calibration/1";

export interface CopierLockStatus {
  readonly market: "DEMO" | "REAL";
  readonly unlocked: boolean;
  readonly reasonsFa: readonly string[];
}

/** DEMO copier lock from the base operational lock status + the record's copy-trading scope flag. */
export function evaluateDemoCopierLock(base: LockStatus): CopierLockStatus {
  if (!base.unlocked) return { market: "DEMO", unlocked: false, reasonsFa: [...base.reasonsFa, "قفل کپی: بدون رکورد مجوز معتبر، کپی معامله در حساب دوم غیرفعال است"] };
  if (base.mode === "UNLOCKED_E2E_FIXTURE_ONLY") return { market: "DEMO", unlocked: true, reasonsFa: [] };
  const scope = (base.record as { scope?: Record<string, unknown> } | null)?.scope;
  if (!scope || scope["copyTradingOwnAccounts"] !== true) {
    return { market: "DEMO", unlocked: false, reasonsFa: ["قفل کپی: محدودهٔ رکورد مجوز کتبی «کپی معامله بین دو حساب خودم» (scope.copyTradingOwnAccounts: true) را شامل نمی‌شود — کپی غیرفعال است"] };
  }
  return { market: "DEMO", unlocked: true, reasonsFa: [] };
}

export function demoCopierLock(i: { record: unknown; e2eFixtureUnlock: boolean; fixtureMarkerPresent: boolean; nowUtcMs: number }): CopierLockStatus {
  return evaluateDemoCopierLock(evaluateLock(i));
}

const parse = (raw: string | undefined): unknown => {
  if (typeof raw !== "string" || raw === "null") return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { invalid: true };
  }
};

export function validRealRecord(x: unknown, nowUtcMs: number): boolean {
  if (typeof x !== "object" || x === null) return false;
  const r = x as Record<string, unknown>;
  const s = r["scope"] as Record<string, unknown> | undefined;
  const vu = r["validUntil"];
  const notExpired = vu === undefined || vu === null || (typeof vu === "string" && Date.parse(`${vu}T23:59:59Z`) >= nowUtcMs);
  return (
    r["schema"] === REAL_COPIER_SCHEMA &&
    typeof r["issuer"] === "string" && (r["issuer"] as string).length >= 3 &&
    typeof r["reference"] === "string" && (r["reference"] as string).length >= 3 &&
    typeof r["documentSha256"] === "string" && /^[0-9a-f]{64}$/.test(r["documentSha256"] as string) &&
    !!s && s["realMarket"] === true && s["copyTradingAcrossOwnAccounts"] === true && s["automatedClicks"] === true &&
    notExpired
  );
}

/** Counts distinct DEMO cycles with both open and close confirmed (FIXTURE cycles never count). */
export function countDemoCycles(x: unknown): number {
  if (typeof x !== "object" || x === null) return 0;
  const r = x as Record<string, unknown>;
  if (r["schema"] !== DEMO_CYCLES_SCHEMA || !Array.isArray(r["cycles"])) return 0;
  const ids = new Set<string>();
  for (const c of r["cycles"] as unknown[]) {
    if (typeof c !== "object" || c === null) continue;
    const k = c as Record<string, unknown>;
    if (k["label"] === "DEMO" && k["openConfirmed"] === true && k["closeConfirmed"] === true && typeof k["leaderTradeId"] === "string") ids.add(k["leaderTradeId"] as string);
  }
  return ids.size;
}

export function validRealCalibration(x: unknown): boolean {
  if (typeof x !== "object" || x === null) return false;
  const r = x as Record<string, unknown>;
  return r["schema"] === REAL_CALIBRATION_SCHEMA && typeof r["pageUrl"] === "string" && typeof r["calibratedOn"] === "string" && typeof r["controls"] === "object" && r["controls"] !== null;
}

export function evaluateRealCopierLock(i: { record: unknown; calibration: unknown; demoCycles: unknown; nowUtcMs: number }): CopierLockStatus {
  const r: string[] = [];
  if (!validRealRecord(i.record, i.nowUtcMs)) r.push("(الف) مجوز کتبی با محدودهٔ «بازار واقعی + کپی معامله بین دو حساب» (permission/REAL_COPIER_PERMISSION.json) ثبت نشده یا نامعتبر است");
  if (!validRealCalibration(i.calibration)) r.push("(ب) کالیبراسیون مالک روی صفحهٔ بازار واقعی (permission/REAL_PAGE_CALIBRATION.json) وجود ندارد — DOM آن صفحه هرگز دیده نشده و حدس زده نمی‌شود");
  const n = countDemoCycles(i.demoCycles);
  if (n < MIN_DEMO_CYCLES) r.push(`(ج) فقط ${n} چرخهٔ موفق کپی در دمو ثبت شده؛ حداقل ${MIN_DEMO_CYCLES} لازم است (permission/COPIER_DEMO_CYCLES.json)`);
  if (!REAL_ADAPTER_IMPLEMENTED) r.push("این نسخه هیچ کدی برای صفحهٔ بازار واقعی ندارد؛ پس از (الف) تا (ج) باید نسخهٔ جدیدِ بازبینی‌شده ساخته شود");
  return { market: "REAL", unlocked: false, reasonsFa: r };
}

/** Lock of THIS build for the real market (always LOCKED in 1.3.0-dev). */
export function currentRealCopierLock(nowUtcMs: number): CopierLockStatus {
  return evaluateRealCopierLock({ record: parse(typeof __DG_REAL_COPIER_RECORD__ === "string" ? __DG_REAL_COPIER_RECORD__ : undefined), calibration: parse(typeof __DG_REAL_PAGE_CALIBRATION__ === "string" ? __DG_REAL_PAGE_CALIBRATION__ : undefined), demoCycles: parse(typeof __DG_COPIER_DEMO_CYCLES__ === "string" ? __DG_COPIER_DEMO_CYCLES__ : undefined), nowUtcMs });
}
