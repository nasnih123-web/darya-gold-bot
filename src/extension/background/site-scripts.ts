/**
 * Runtime registration of the observation-only generic content script (1.2), chrome.* injected so it is
 * unit-testable. A site gets the script ONLY when (1) the owner added it (`dg.sites.v1`) AND (2) its
 * optional host permission was granted by the owner for that exact origin (chrome.permissions.request in
 * the popup). Removing either removes the registration. Never <all_urls>; never the DaryaGold script.
 */
import type { GenericSiteConfig } from "../../sites/generic-adapter";

export const GENERIC_SCRIPT_FILE = "generic-content.js";
export const GENERIC_SCRIPT_PREFIX = "dg-generic-";
export const scriptIdFor = (origin: string): string => `${GENERIC_SCRIPT_PREFIX}${origin.replace(/[^a-z0-9]/gi, "_")}`;
export const matchFor = (origin: string): string => `${origin}/*`;

export interface ScriptingApi {
  getRegistered(): Promise<{ id: string }[]>;
  register(scripts: { id: string; matches: string[]; js: string[]; runAt: "document_idle"; allFrames: false; persistAcrossSessions: true }[]): Promise<void>;
  unregister(ids: string[]): Promise<void>;
  hasPermission(origin: string): Promise<boolean>;
}

export async function reconcileGenericScripts(sites: readonly GenericSiteConfig[], api: ScriptingApi): Promise<{ registered: string[]; removed: string[] }> {
  const want = new Map<string, GenericSiteConfig>();
  for (const s of sites) if (/^https:\/\/[^/]+$/.test(s.origin) && (await api.hasPermission(s.origin))) want.set(scriptIdFor(s.origin), s);
  const regs = (await api.getRegistered()).map((r) => r.id).filter((id) => id.startsWith(GENERIC_SCRIPT_PREFIX));
  const removed = regs.filter((id) => !want.has(id));
  if (removed.length) await api.unregister(removed);
  const missing = [...want.entries()].filter(([id]) => !regs.includes(id));
  if (missing.length) await api.register(missing.map(([id, s]) => ({ id, matches: [matchFor(s.origin)], js: [GENERIC_SCRIPT_FILE], runAt: "document_idle" as const, allFrames: false as const, persistAcrossSessions: true as const })));
  return { registered: missing.map(([id]) => id), removed };
}
