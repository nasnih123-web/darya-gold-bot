/**
 * Demo verification (spec §4 condition 3): the demo sign must come from the SITE's own document,
 * outside every extension element, AND the URL must pass the exact guard. Text produced by this
 * extension (panel, logs) can never satisfy it: the panel lives in a closed shadow root and every
 * candidate inside the extension host is explicitly excluded.
 *
 * 1.2.1 (real-page observation 2026-12-24, read-only, docs/reports/REAL_PAGE_OBSERVATION_2026-12-24.md):
 * verification no longer depends on any panel/heading text. ALL of these are required:
 *   1. exact URL https://daryagold.com/market/demo/mazaneh (url-guard.ts);
 *   2. document title exactly «دموی معاملات مظنه طلا» (observed tab title / AXWebArea name);
 *   3. a visible, site-owned breadcrumb LINK «دمو معاملات مظنه» whose href resolves exactly to
 *      https://daryagold.com/market/demo (observed back-link at the top of the market page);
 *   4. NOT the «دسترسی محدود» (restricted access) lock page — observed on the first render right after
 *      sign-in; one reload of the same URL loaded the trading DOM ⇒ NOT_VERIFIED + hint «صفحه را یک بار تازه کنید».
 * Supporting only (reported, never sufficient, never required): the top-nav «دمو» item marked active.
 * Optional calibrated indicator (owner-picked) is an ADDITIONAL requirement when present.
 */
import { checkUrl, ALLOWED_ORIGIN, ALLOWED_PATH } from "./url-guard";
import { isExtensionOwned } from "./page-reader";
import { DEMO_PAGE_HEADING, norm, ownText } from "./hints";

export const DEMO_DOC_TITLE = "دموی معاملات مظنه طلا";
export const DEMO_BREADCRUMB_TEXT = "دمو معاملات مظنه";
/** Parent of the allowed demo path (the site's demo section), derived — never a free-form market path. */
export const DEMO_BREADCRUMB_HREF = `${ALLOWED_ORIGIN}${ALLOWED_PATH.replace(/\/mazaneh$/, "")}`;
export const ACCESS_LOCK_TEXT = /^دسترسی محدود$/;
export const RELOAD_HINT_FA = "صفحه را یک بار تازه کنید";

export type DemoReason =
  | "OK"
  | "URL"
  | "ACCESS_LOCKED"
  | "TITLE"
  | "NO_BREADCRUMB"
  | "CALIBRATED_MISSING"
  | "CALIBRATED_AMBIGUOUS"
  | "CALIBRATED_IN_EXTENSION"
  | "CALIBRATED_NO_DEMO_TEXT"
  | "NO_DEMO_SIGN";

export interface DemoVerification {
  readonly verified: boolean;
  readonly reason: DemoReason;
  readonly evidence: string | null;
  /** Persian action hint for the panel (e.g. reload on the lock page). */
  readonly hintFa?: string | null;
  /** Supporting signal only: the site's top-nav «دمو» item is marked active. */
  readonly activeDemoNav?: boolean;
}

export const DEMO_REASON_FA: Readonly<Record<DemoReason, string>> = {
  OK: "تأیید شد",
  URL: "نشانی صفحه دقیقاً /market/demo/mazaneh نیست",
  ACCESS_LOCKED: "صفحهٔ «دسترسی محدود» نمایش داده شده است",
  TITLE: `عنوان صفحه «${DEMO_DOC_TITLE}» نیست`,
  NO_BREADCRUMB: `پیوند «${DEMO_BREADCRUMB_TEXT}» به بخش دموی سایت پیدا نشد`,
  CALIBRATED_MISSING: "نشانهٔ دموی کالیبره‌شده پیدا نشد",
  CALIBRATED_AMBIGUOUS: "نشانهٔ دموی کالیبره‌شده مبهم است",
  CALIBRATED_IN_EXTENSION: "نشانهٔ کالیبره‌شده متعلق به افزونه است",
  CALIBRATED_NO_DEMO_TEXT: "متن نشانهٔ کالیبره‌شده عنوان دموی مظنه نیست",
  NO_DEMO_SIGN: "نشانهٔ دمو پیدا نشد",
};

const isHidden = (el: Element): boolean =>
  el.closest("[hidden], [aria-hidden='true'], [style*='display: none'], [style*='display:none'], [style*='visibility: hidden']") !== null;

function siteElements(doc: Document, selector = "*"): Element[] {
  if (!doc.body) return [];
  return Array.from(doc.body.querySelectorAll(selector)).filter((e) => !isExtensionOwned(e) && !["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT"].includes(e.tagName));
}

const stripPath = (p: string): string => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);

/** The restricted-access lock page («دسترسی محدود») is showing in the site DOM. */
export function isAccessLocked(doc: Document): boolean {
  return siteElements(doc).some((e) => ACCESS_LOCK_TEXT.test(ownText(e)) && !isHidden(e));
}

/** Site-owned, visible breadcrumb links «دمو معاملات مظنه» → exactly https://daryagold.com/market/demo. */
export function findDemoBreadcrumb(doc: Document, pageHref: string): Element | null {
  for (const a of siteElements(doc, "a[href]")) {
    if (isHidden(a) || norm(a.textContent) !== DEMO_BREADCRUMB_TEXT) continue;
    let u: URL;
    try {
      u = new URL(a.getAttribute("href") ?? "", pageHref);
    } catch {
      continue;
    }
    // href (not origin+path) so user-info in the link makes it differ; query/hash ignored.
    if (stripPath(u.href.split(/[?#]/)[0] ?? "") === DEMO_BREADCRUMB_HREF) return a;
  }
  return null;
}

/** Supporting signal: site nav «دمو» (emoji/icon ignored) marked active/selected/current. */
export function hasActiveDemoNav(doc: Document): boolean {
  return siteElements(doc, "a, button, [role='tab'], [role='button'], li").some((e) => {
    const t = norm(e.textContent).replace(/[^\p{L}\s]/gu, "").trim();
    if (t !== "دمو") return false;
    if (["true", "page"].includes(e.getAttribute("aria-current") ?? "")) return true;
    if (e.getAttribute("aria-pressed") === "true" || e.getAttribute("aria-selected") === "true") return true;
    return /\b(active|selected|is-active|current)\b/i.test(e.getAttribute("class") ?? "");
  });
}

function checkCalibrated(doc: Document, selector: string): DemoVerification | null {
  let matches: Element[];
  try {
    matches = Array.from(doc.querySelectorAll(selector));
  } catch {
    matches = [];
  }
  const site = matches.filter((e) => !isExtensionOwned(e));
  if (matches.length > 0 && site.length === 0) return { verified: false, reason: "CALIBRATED_IN_EXTENSION", evidence: null };
  if (site.length === 0) return { verified: false, reason: "CALIBRATED_MISSING", evidence: null };
  if (site.length > 1) return { verified: false, reason: "CALIBRATED_AMBIGUOUS", evidence: null };
  const text = norm(site[0]?.textContent);
  // A bare «دمو» (nav menu item, another extension's panel) is not evidence — observed 2026-12-23.
  if (!DEMO_PAGE_HEADING.test(text)) return { verified: false, reason: "CALIBRATED_NO_DEMO_TEXT", evidence: text.slice(0, 60) };
  return null;
}

export function verifyDemo(doc: Document, href: string, calibratedSelector?: string): DemoVerification {
  if (!checkUrl(href).ok) return { verified: false, reason: "URL", evidence: null, hintFa: null };
  const activeDemoNav = hasActiveDemoNav(doc);
  if (isAccessLocked(doc)) return { verified: false, reason: "ACCESS_LOCKED", evidence: "دسترسی محدود", hintFa: RELOAD_HINT_FA, activeDemoNav };
  const title = norm(doc.title);
  if (title !== DEMO_DOC_TITLE) return { verified: false, reason: "TITLE", evidence: title.slice(0, 60) || null, hintFa: null, activeDemoNav };
  const crumb = findDemoBreadcrumb(doc, href);
  if (!crumb) return { verified: false, reason: "NO_BREADCRUMB", evidence: null, hintFa: null, activeDemoNav };
  if (calibratedSelector) {
    const bad = checkCalibrated(doc, calibratedSelector);
    if (bad) return { ...bad, hintFa: null, activeDemoNav };
  }
  const evidence = `عنوان «${DEMO_DOC_TITLE}» + پیوند «${DEMO_BREADCRUMB_TEXT}» به بخش دمو${activeDemoNav ? " + منوی «دمو» فعال" : ""}`;
  return { verified: true, reason: "OK", evidence, hintFa: null, activeDemoNav };
}
