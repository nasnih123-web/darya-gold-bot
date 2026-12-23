/**
 * Demo verification (spec §4 condition 3): the demo sign must come from the site's own DOM,
 * outside every extension element, AND the URL must pass the exact guard. Text produced by
 * this extension (panel, logs) can never satisfy it: the panel lives in a closed shadow root
 * and every candidate inside the extension host is explicitly excluded.
 *
 * Two modes (tightened 2026-12-23 after the owner's real-page screenshots showed a «دمو» nav
 * menu item and another extension's «… فقط دمو» panel on the page — a bare «دمو» proves nothing):
 *  1. Calibrated: the picked element must exist, be unique, be site-owned and its text must be
 *     the page-specific heading «دمو(ی) معاملات مظنه (طلا)».
 *  2. Heuristic: a visible site-owned element whose own text is that page-specific heading.
 */
import { checkUrl } from "./url-guard";
import { isExtensionOwned } from "./page-reader";
import { DEMO_PAGE_HEADING, findDemoHeading } from "./hints";

export interface DemoVerification {
  readonly verified: boolean;
  readonly reason: "OK" | "URL" | "CALIBRATED_MISSING" | "CALIBRATED_AMBIGUOUS" | "CALIBRATED_IN_EXTENSION" | "CALIBRATED_NO_DEMO_TEXT" | "NO_DEMO_SIGN";
  readonly evidence: string | null;
}



export function verifyDemo(doc: Document, href: string, calibratedSelector?: string): DemoVerification {
  if (!checkUrl(href).ok) return { verified: false, reason: "URL", evidence: null };

  if (calibratedSelector) {
    let matches: Element[];
    try {
      matches = Array.from(doc.querySelectorAll(calibratedSelector));
    } catch {
      matches = [];
    }
    const site = matches.filter((e) => !isExtensionOwned(e));
    if (matches.length > 0 && site.length === 0) return { verified: false, reason: "CALIBRATED_IN_EXTENSION", evidence: null };
    if (site.length === 0) return { verified: false, reason: "CALIBRATED_MISSING", evidence: null };
    if (site.length > 1) return { verified: false, reason: "CALIBRATED_AMBIGUOUS", evidence: null };
    const text = (site[0]?.textContent ?? "").replace(/\s+/g, " ").trim();
    // Must be the page-specific heading (e.g. «دمو معاملات مظنه»): a bare «دمو» (nav menu item,
    // another extension's panel) is not evidence — observed on the real page 2026-12-23.
    if (!DEMO_PAGE_HEADING.test(text)) return { verified: false, reason: "CALIBRATED_NO_DEMO_TEXT", evidence: text.slice(0, 60) };
    return { verified: true, reason: "OK", evidence: text };
  }

  const h = findDemoHeading(doc);
  if (h && !(h as HTMLElement).hidden && h.getAttribute("aria-hidden") !== "true") return { verified: true, reason: "OK", evidence: (h.textContent ?? "").replace(/\s+/g, " ").trim() };
  return { verified: false, reason: "NO_DEMO_SIGN", evidence: null };
}
