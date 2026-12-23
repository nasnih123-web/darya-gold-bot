/**
 * Demo verification (spec §4 condition 3): the demo sign must come from the site's own DOM,
 * outside every extension element, AND the URL must pass the exact guard. Text produced by
 * this extension (panel, logs) can never satisfy it: the panel lives in a closed shadow root
 * and every candidate inside the extension host is explicitly excluded.
 *
 * Two modes:
 *  1. Calibrated: the user picked the site's demo indicator element; it must exist, be unique,
 *     be site-owned and its own text must contain "دمو".
 *  2. Heuristic (no calibration): a short, visible-text, site-owned leaf element whose text is
 *     a demo label (e.g. "دمو", "حساب دمو", "بازار دمو"). Long texts/paragraphs are ignored so
 *     a menu sentence or article does not count.
 */
import { checkUrl } from "./url-guard";
import { isExtensionOwned } from "./page-reader";

export interface DemoVerification {
  readonly verified: boolean;
  readonly reason: "OK" | "URL" | "CALIBRATED_MISSING" | "CALIBRATED_AMBIGUOUS" | "CALIBRATED_IN_EXTENSION" | "CALIBRATED_NO_DEMO_TEXT" | "NO_DEMO_SIGN";
  readonly evidence: string | null;
}

const DEMO_LABEL = /^(?:حساب|بازار|معاملات|محیط|نسخه|حالت)?\s*(?:آزمایشی\s*)?\(?\s*دمو\s*\)?$/u;
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TITLE", "META"]);

function ownText(el: Element): string {
  let s = "";
  for (const n of Array.from(el.childNodes)) if (n.nodeType === 3) s += n.textContent ?? "";
  return s.replace(/\s+/g, " ").trim();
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
    if (!text.includes("دمو") || text.length > 60) return { verified: false, reason: "CALIBRATED_NO_DEMO_TEXT", evidence: text.slice(0, 60) };
    return { verified: true, reason: "OK", evidence: text };
  }

  const body = doc.body;
  if (!body) return { verified: false, reason: "NO_DEMO_SIGN", evidence: null };
  const walker = doc.createTreeWalker(body, 1 /* NodeFilter.SHOW_ELEMENT */);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const el = n as Element;
    if (SKIP_TAGS.has(el.tagName) || isExtensionOwned(el)) continue;
    if ((el as HTMLElement).hidden || el.getAttribute("aria-hidden") === "true") continue;
    const t = ownText(el);
    if (t.length === 0 || t.length > 30) continue;
    if (DEMO_LABEL.test(t)) return { verified: true, reason: "OK", evidence: t };
  }
  return { verified: false, reason: "NO_DEMO_SIGN", evidence: null };
}
