/**
 * Site registry (1.2): resolves a page URL to its adapter. Built-in adapters first (DaryaGold demo
 * mazaneh), then the owner's generic sites (chrome.storage.local `dg.sites.v1`). A generic site can never
 * shadow a built-in one (an origin that has a built-in adapter cannot be added as generic).
 */
import { DARYAGOLD_ADAPTER } from "./daryagold-adapter";
import { genericAdapter, isGenericSiteConfig, siteIdFor, type GenericSiteConfig } from "./generic-adapter";
import { normaliseOrigin, type SiteAdapter } from "./site-adapter";

export const SITES_KEYS = { sites: "dg.sites.v1", calibration: (origin: string) => `dg.siteCal.v1:${origin}` } as const;

export const BUILTIN_ADAPTERS: readonly SiteAdapter[] = Object.freeze([DARYAGOLD_ADAPTER]);

export class SiteRegistry {
  private readonly generic = new Map<string, SiteAdapter>();

  constructor(sites: readonly GenericSiteConfig[] = []) {
    for (const s of sites) if (isGenericSiteConfig(s) && !this.isBuiltinOrigin(s.origin)) this.generic.set(s.origin, genericAdapter(s));
  }

  isBuiltinOrigin(origin: string): boolean {
    return BUILTIN_ADAPTERS.some((a) => a.origin === origin);
  }

  /** Built-in adapter for the URL, else the owner's generic adapter for its origin, else null. */
  resolve(href: string): SiteAdapter | null {
    for (const a of BUILTIN_ADAPTERS) if (a.matchesUrl(href)) return a;
    let origin: string;
    try {
      origin = new URL(href).origin;
    } catch {
      return null;
    }
    const g = this.generic.get(origin);
    return g && g.matchesUrl(href) ? g : null;
  }

  byId(id: string): SiteAdapter | null {
    return BUILTIN_ADAPTERS.find((a) => a.id === id) ?? [...this.generic.values()].find((a) => a.id === id) ?? null;
  }

  list(): readonly SiteAdapter[] {
    return [...BUILTIN_ADAPTERS, ...this.generic.values()];
  }
}

/** Validates an owner request to add a generic site. */
export function newGenericSite(input: string, labelFa: string, nowUtcMs: number, pathPrefix = ""): { ok: true; site: GenericSiteConfig } | { ok: false; reasonFa: string } {
  const origin = normaliseOrigin(input);
  if (!origin) return { ok: false, reasonFa: "نشانی نامعتبر است (فقط https، بدون پورت و نام کاربری)." };
  if (BUILTIN_ADAPTERS.some((a) => a.origin === origin)) return { ok: false, reasonFa: "این سایت آداپتور اختصاصی دارد و نباید به‌صورت عمومی اضافه شود." };
  if (pathPrefix && !pathPrefix.startsWith("/")) return { ok: false, reasonFa: "پیشوند مسیر باید با / شروع شود." };
  return { ok: true, site: { origin, labelFa: labelFa.trim().slice(0, 60) || origin, pathPrefix, roundTripCost: null, addedAtUtcMs: nowUtcMs } };
}

export { siteIdFor };
