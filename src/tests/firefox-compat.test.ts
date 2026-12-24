/**
 * 1.3.1 Firefox build — STATIC checks only (no Firefox runtime in this suite; see docs/FIREFOX.fa.md):
 *  - the separate Firefox manifest grants exactly what the Chrome manifest grants and uses the Firefox MV3 form;
 *  - every chrome.* API the shipped sources call is on the list of APIs MDN documents for Firefox ≥ 128
 *    (Firefox exposes the `chrome` namespace with promise-returning APIs in MV3, so no shim is needed).
 * Runtime behaviour in Firefox is NOT TESTED here.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const chromeM = JSON.parse(readFileSync("src/extension/static/manifest.json", "utf8")) as Record<string, unknown>;
const ff = JSON.parse(readFileSync("src/extension/static/manifest.firefox.json", "utf8")) as Record<string, unknown> & { browser_specific_settings: { gecko: { id: string; strict_min_version: string } }; background: unknown };

/** APIs used by the product, each documented on MDN as supported in Firefox (version of first support ≤ 128). */
const FIREFOX_OK = new Set([
  "action.setBadgeBackgroundColor",
  "action.setBadgeText",
  "permissions.contains",
  "permissions.onAdded",
  "permissions.onRemoved",
  "permissions.remove",
  "permissions.request",
  "runtime.getURL",
  "runtime.id",
  "runtime.onInstalled",
  "runtime.onMessage",
  "runtime.onStartup",
  "runtime.sendMessage",
  "scripting.executeScript",
  "scripting.getRegisteredContentScripts",
  "scripting.registerContentScripts",
  "scripting.unregisterContentScripts",
  "storage.local",
  "storage.onChanged",
  "tabs.query",
  "tabs.sendMessage",
]);

function files(d: string): string[] {
  return readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("Firefox manifest (separate file)", () => {
  it("same name, version, permissions, host permissions, content scripts, action, CSP and icons as Chrome", () => {
    for (const k of ["name", "version", "permissions", "optional_host_permissions", "host_permissions", "content_scripts", "action", "content_security_policy", "icons"]) expect(ff[k], k).toEqual(chromeM[k]);
  });
  it("Firefox MV3 form: background.scripts, gecko id, strict_min_version 128, no Chrome-only keys", () => {
    expect(ff["manifest_version"]).toBe(3);
    expect(ff.background).toEqual({ scripts: ["background.js"] });
    expect(ff.browser_specific_settings.gecko.id).toBe("darya-gold-bot@local");
    expect(ff.browser_specific_settings.gecko.strict_min_version).toBe("128.0");
    for (const k of ["minimum_chrome_version", "version_name"]) expect(k in ff, k).toBe(false);
  });
});

describe("chrome.* APIs used by the shipped sources are documented for Firefox ≥ 128", () => {
  it("every call site is on the Firefox list", () => {
    const used = new Set<string>();
    for (const f of files("src/extension").concat(files("src/storage"))) {
      for (const m of readFileSync(f, "utf8").matchAll(/\bchrome\.([a-zA-Z]+)\.([a-zA-Z]+)/g)) used.add(`${m[1]}.${m[2]}`);
    }
    expect(used.size).toBeGreaterThan(10);
    const unknown = [...used].filter((u) => !FIREFOX_OK.has(u));
    expect(unknown).toEqual([]);
  });
});
