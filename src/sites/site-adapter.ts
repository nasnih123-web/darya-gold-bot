/**
 * Multi-site architecture (1.2). A SiteAdapter describes ONE site: where its content script runs, which
 * page it activates on, what it can read, which controls exist, how demo mode is verified from the
 * site's own DOM, what must never be touched (denylist) and whether clicking is possible at all.
 *
 * SAFETY (build-level, not a setting):
 *  - clickCapability "NONE": observation + dry run only. The generic, owner-calibrated adapter is always
 *    NONE and its content bundle contains no click code at all (generic-content.js).
 *  - clickCapability "GATED_DEMO": only for a built-in adapter that has (1) an exact demo URL allowlist,
 *    (2) demo verification independent of any extension text, (3) a denylist, and (4) its own written-
 *    permission record embedded at build time. Today exactly one adapter qualifies: DaryaGold demo mazaneh.
 *    `clickPolicy` re-derives this from the frozen CLICK_CAPABLE_ADAPTERS table; nothing at runtime can
 *    add an adapter to it.
 */
import type { DemoVerification } from "../extension/content/demo-verify";

export type ClickCapability = "NONE" | "GATED_DEMO";

export interface SiteReadField {
  readonly id: string;
  readonly labelFa: string;
  /** True for the field whose changes are the site price series (lag measurement). */
  readonly isPrice?: boolean;
}

export interface SiteAdapter {
  readonly id: string;
  readonly kind: "BUILTIN" | "GENERIC_CALIBRATED";
  readonly displayNameFa: string;
  /** Origin (scheme + host) the content script runs on. */
  readonly origin: string;
  /** Exact activation check for the page (e.g. the demo path only). */
  matchesUrl(href: string): boolean;
  /** Fields the adapter reads (price, spread, balances, portfolio, margin, …). */
  readonly readFields: readonly SiteReadField[];
  /** Order controls the adapter knows about (volume input, buy/sell buttons, open-trade row close). */
  readonly controlFields: readonly string[];
  readonly clickCapability: ClickCapability;
  /** GATED_DEMO only: the exact demo page URLs; empty for NONE. */
  readonly demoUrlAllowlist: readonly string[];
  /** Demo verification from the site's own DOM (never from extension text). */
  verifyDemo(doc: Document, href: string, calibratedSelector?: string): DemoVerification;
  /** Elements that must never be used as a control (portfolio close, cancel order, …); null = not denied. */
  denyReason(el: Element): string | null;
  /** Units of the site price for display (e.g. «تومان/مثقال», «خط»), when known. */
  readonly priceUnitFa: string | null;
}

/**
 * Frozen table of adapters that MAY ever click, with the permission scope URL their written-permission
 * record must carry. Adding a site here is a code change reviewed in the repository, never a setting.
 */
export const CLICK_CAPABLE_ADAPTERS: Readonly<Record<string, { readonly permissionScopeUrl: string }>> = Object.freeze({
  "daryagold-demo-mazaneh": Object.freeze({ permissionScopeUrl: "https://daryagold.com/market/demo/mazaneh" }),
});

export interface ClickPolicy {
  readonly mayClick: boolean;
  readonly reasonsFa: readonly string[];
}

/**
 * Whether the adapter is even eligible for the gated executor. Necessary, not sufficient: the build-level
 * operational lock, explicit arm and the 10-condition gate still apply on top (unchanged).
 */
export function clickPolicy(a: SiteAdapter, permissionScopeUrl: string | null): ClickPolicy {
  const r: string[] = [];
  if (a.kind !== "BUILTIN") r.push("آداپتور عمومی (کالیبره‌شده توسط مالک) فقط مشاهده و اجرای خشک است؛ کلیک در آن وجود ندارد.");
  if (a.clickCapability !== "GATED_DEMO") r.push("این سایت توانایی کلیک ندارد (فقط مشاهده).");
  const entry = Object.prototype.hasOwnProperty.call(CLICK_CAPABLE_ADAPTERS, a.id) ? CLICK_CAPABLE_ADAPTERS[a.id] : undefined;
  if (!entry) r.push("این آداپتور در جدول ثابت آداپتورهای مجاز به کلیک نیست.");
  if (!a.demoUrlAllowlist.length) r.push("فهرست دقیق نشانی دمو ندارد.");
  if (entry && !a.demoUrlAllowlist.includes(entry.permissionScopeUrl)) r.push("نشانی دموی آداپتور با دامنهٔ مجوز یکی نیست.");
  if (entry && permissionScopeUrl !== entry.permissionScopeUrl) r.push("رکورد مجوز کتبی این سایت در ساخت وجود ندارد.");
  return { mayClick: r.length === 0, reasonsFa: r };
}

/** True when the URL carries no user-info (credentials): its href is exactly origin + path + query + hash. */
const noUserInfo = (u: URL): boolean => u.href === `${u.origin}${u.pathname}${u.search}${u.hash}`;

/** Exact-origin check (https only, no credentials, no port). */
export function sameOrigin(href: string, origin: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === "https:" && noUserInfo(u) && u.port === "" && u.origin === origin;
  } catch {
    return false;
  }
}

/** Normalises an owner-entered site to an https origin, or null. */
export function normaliseOrigin(input: string): string | null {
  try {
    const u = new URL(/^https?:\/\//i.test(input.trim()) ? input.trim() : `https://${input.trim()}`);
    if (u.protocol !== "https:" || !noUserInfo(u) || u.port || !u.hostname.includes(".")) return null;
    return u.origin;
  } catch {
    return null;
  }
}
