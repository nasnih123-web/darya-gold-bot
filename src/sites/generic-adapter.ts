/**
 * Generic, owner-calibrated adapter (1.2): works on ANY https site the owner adds. The owner picks the
 * price element (and optionally a spread element) by point-and-click; the selector fingerprint is saved
 * per origin. Observation (price series + lag measurement against the world ounce) and dry run only:
 * clickCapability is NONE, demo verification always fails (no site-specific demo signal is known), and
 * the generic content bundle ships no click code.
 */
import { sameOrigin, type SiteAdapter } from "./site-adapter";
import type { DemoVerification } from "../extension/content/demo-verify";

export const GENERIC_READ_FIELDS = [
  { id: "price", labelFa: "قیمت (عنصر انتخاب‌شده)", isPrice: true },
  { id: "spread", labelFa: "اسپرد (اختیاری)" },
] as const;
export type GenericField = (typeof GENERIC_READ_FIELDS)[number]["id"];

export interface GenericSiteConfig {
  readonly origin: string;
  readonly labelFa: string;
  /** Optional path prefix to restrict activation (e.g. "/trade"); "" = whole origin. */
  readonly pathPrefix: string;
  /** Owner-entered round-trip cost in site price units (dry-run signal only); null ⇒ no signal. */
  readonly roundTripCost: number | null;
  readonly addedAtUtcMs: number;
}

export interface GenericCalibration {
  readonly price?: string;
  readonly spread?: string;
  readonly calibratedAtUtcMs?: number;
}

export const siteIdFor = (origin: string): string => `generic:${origin}`;

export function isGenericSiteConfig(x: unknown): x is GenericSiteConfig {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return typeof o["origin"] === "string" && typeof o["labelFa"] === "string" && typeof o["pathPrefix"] === "string" && (o["roundTripCost"] === null || typeof o["roundTripCost"] === "number");
}

export function isGenericCalibration(x: unknown): x is GenericCalibration {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return (o["price"] === undefined || typeof o["price"] === "string") && (o["spread"] === undefined || typeof o["spread"] === "string");
}

const NOT_SUPPORTED: DemoVerification = Object.freeze({ verified: false, reason: "NO_DEMO_SIGN" as const, evidence: null });

export function genericAdapter(cfg: GenericSiteConfig): SiteAdapter {
  return Object.freeze({
    id: siteIdFor(cfg.origin),
    kind: "GENERIC_CALIBRATED" as const,
    displayNameFa: cfg.labelFa || cfg.origin,
    origin: cfg.origin,
    matchesUrl: (href: string) => {
      if (!sameOrigin(href, cfg.origin)) return false;
      return cfg.pathPrefix === "" || new URL(href).pathname.startsWith(cfg.pathPrefix);
    },
    readFields: GENERIC_READ_FIELDS,
    controlFields: [],
    clickCapability: "NONE" as const,
    demoUrlAllowlist: [],
    verifyDemo: () => NOT_SUPPORTED,
    denyReason: () => "GENERIC_SITE_NO_CONTROLS",
    priceUnitFa: null,
  });
}
