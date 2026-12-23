/**
 * Operational click lock (remediation spec §10, §12, §17). BUILD-LEVEL, not a UI setting.
 *
 * A ticked box in the panel or the text USER_DECLARED is NOT a permission document. Operational
 * clicking on the real site is therefore hard-disabled in every build unless the build itself was
 * produced from a repository that contains a documented WRITTEN-PERMISSION RECORD at
 * `permission/WRITTEN_PERMISSION.json` (schema below, see permission/README.md). The record holds
 * only metadata the owner chose to publish (issuer, date, reference, scope) plus the SHA-256 of the
 * owner's private copy of the document; the document itself is never committed.
 *
 * scripts/build.mjs embeds that file (or `null`) as the compile-time constant
 * `__DG_PERMISSION_RECORD__`. Nothing at runtime — no message, no storage key, no panel control —
 * can change it. Without a valid record the DomPageActuator refuses every click and arming is
 * refused (actuator readiness is non-empty).
 *
 * The E2E build (scripts/build-e2e.mjs, never packaged) sets `__DG_E2E_FIXTURE_UNLOCK__ = true`;
 * even then the lock opens ONLY on a page carrying the local fixture marker
 * <meta name="dg-e2e-fixture" content="LOCAL-FIXTURE-NOT-DARYAGOLD">, which the real site never has.
 *
 * A valid record is necessary, not sufficient: every other gate (exact URL, site-owned demo heading,
 * explicit arm, ten-condition gate re-evaluated before the click, calibrated close button, …) still
 * applies. Technical success is not permission (spec §12).
 */
declare const __DG_PERMISSION_RECORD__: string | undefined;
declare const __DG_E2E_FIXTURE_UNLOCK__: boolean | undefined;

export const PERMISSION_SCHEMA = "dg-written-permission/1";
export const DEMO_SCOPE_URL = "https://daryagold.com/market/demo/mazaneh";
export const E2E_FIXTURE_META = { name: "dg-e2e-fixture", content: "LOCAL-FIXTURE-NOT-DARYAGOLD" } as const;

export interface WrittenPermissionRecord {
  readonly schema: typeof PERMISSION_SCHEMA;
  /** Who issued the written permission, e.g. "DaryaGold support". */
  readonly issuer: string;
  /** Issue date of the document, YYYY-MM-DD. */
  readonly issuedOn: string;
  /** Ticket / letter / message reference given by the issuer. */
  readonly reference: string;
  readonly scope: {
    readonly url: typeof DEMO_SCOPE_URL;
    readonly demoOnly: true;
    readonly automatedClicks: true;
    /** 1.3: required by the TRADE COPIER (copying between the owner's two accounts), see core/copier/copier-lock.ts. */
    readonly copyTradingOwnAccounts?: true;
  };
  /** SHA-256 (64 hex) of the owner's private copy of the document (the document is NOT committed). */
  readonly documentSha256: string;
  readonly recordedBy: string;
  /** YYYY-MM-DD the owner committed this record. */
  readonly recordedOn: string;
  /** Optional expiry YYYY-MM-DD (inclusive); null/absent = no stated expiry. */
  readonly validUntil?: string | null;
}

export type LockMode = "LOCKED" | "UNLOCKED_PERMISSION_RECORDED" | "UNLOCKED_E2E_FIXTURE_ONLY";

export interface LockStatus {
  readonly unlocked: boolean;
  readonly mode: LockMode;
  readonly reasonsFa: readonly string[];
  readonly record: WrittenPermissionRecord | null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v: unknown, min = 1): v is string => typeof v === "string" && v.trim().length >= min;

export function validatePermissionRecord(x: unknown, nowUtcMs: number): { ok: true; record: WrittenPermissionRecord } | { ok: false; problems: string[] } {
  const p: string[] = [];
  if (typeof x !== "object" || x === null) return { ok: false, problems: ["record is not an object"] };
  const r = x as Record<string, unknown>;
  if (r["schema"] !== PERMISSION_SCHEMA) p.push("schema");
  if (!str(r["issuer"], 3)) p.push("issuer");
  if (!str(r["issuedOn"]) || !DATE.test(r["issuedOn"] as string) || !Number.isFinite(Date.parse(r["issuedOn"] as string))) p.push("issuedOn");
  if (!str(r["reference"], 3)) p.push("reference");
  const s = r["scope"] as Record<string, unknown> | undefined;
  if (!s || s["url"] !== DEMO_SCOPE_URL || s["demoOnly"] !== true || s["automatedClicks"] !== true) p.push("scope");
  if (!str(r["documentSha256"]) || !/^[0-9a-f]{64}$/.test(r["documentSha256"] as string)) p.push("documentSha256");
  if (!str(r["recordedBy"], 2)) p.push("recordedBy");
  if (!str(r["recordedOn"]) || !DATE.test(r["recordedOn"] as string)) p.push("recordedOn");
  const issued = Date.parse(String(r["issuedOn"]));
  if (Number.isFinite(issued) && issued > nowUtcMs) p.push("issuedOn in the future");
  const vu = r["validUntil"];
  if (vu !== undefined && vu !== null) {
    if (!str(vu) || !DATE.test(vu as string)) p.push("validUntil");
    else if (Date.parse(`${vu as string}T23:59:59Z`) < nowUtcMs) p.push("validUntil expired");
  }
  return p.length ? { ok: false, problems: p } : { ok: true, record: x as WrittenPermissionRecord };
}

/** The compile-time permission record (null when the build had none or it does not parse). */
export function compiledPermissionRecord(): unknown {
  const raw = typeof __DG_PERMISSION_RECORD__ === "string" ? __DG_PERMISSION_RECORD__ : null;
  if (raw === null || raw === "null") return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { invalid: true };
  }
}

export const compiledE2eFixtureUnlock = (): boolean => typeof __DG_E2E_FIXTURE_UNLOCK__ === "boolean" && __DG_E2E_FIXTURE_UNLOCK__ === true;

/** Pure evaluation (inputs injected; used by tests and by `currentLockStatus`). */
export function evaluateLock(i: { record: unknown; e2eFixtureUnlock: boolean; fixtureMarkerPresent?: boolean; nowUtcMs: number }): LockStatus {
  if (i.e2eFixtureUnlock) {
    if (i.fixtureMarkerPresent === true) return { unlocked: true, mode: "UNLOCKED_E2E_FIXTURE_ONLY", reasonsFa: [], record: null };
    return { unlocked: false, mode: "LOCKED", reasonsFa: ["ساخت آزمایشی E2E فقط روی صفحهٔ FIXTURE محلی باز می‌شود؛ نشانهٔ FIXTURE در این صفحه نیست"], record: null };
  }
  if (i.record === null || i.record === undefined) {
    return {
      unlocked: false,
      mode: "LOCKED",
      reasonsFa: ["قفل ساخت: سند مجوز کتبی دریاگلد در مخزن ثبت نشده است (permission/WRITTEN_PERMISSION.json)؛ تیک پنل یا USER_DECLARED مجوز نیست — کلیک عملیاتی غیرفعال است"],
      record: null,
    };
  }
  const v = validatePermissionRecord(i.record, i.nowUtcMs);
  if (!v.ok) return { unlocked: false, mode: "LOCKED", reasonsFa: [`قفل ساخت: رکورد مجوز کتبی نامعتبر است (${v.problems.join("، ")})`], record: null };
  return { unlocked: true, mode: "UNLOCKED_PERMISSION_RECORDED", reasonsFa: [], record: v.record };
}

/**
 * Lock status of THIS build now. `fixtureMarkerPresent` comes from the page (extension/content
 * hasFixtureMarker); it matters only in the E2E build.
 */
export function currentLockStatus(nowUtcMs: number, fixtureMarkerPresent = false): LockStatus {
  return evaluateLock({ record: compiledPermissionRecord(), e2eFixtureUnlock: compiledE2eFixtureUnlock(), fixtureMarkerPresent, nowUtcMs });
}
