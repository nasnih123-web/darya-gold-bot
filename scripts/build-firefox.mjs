// Firefox build (1.3.1): dist-firefox/ = the production dist/ (same bundles, same compiled locks) with the
// SEPARATE Firefox manifest src/extension/static/manifest.firefox.json (MV3, background.scripts instead of
// service_worker, browser_specific_settings.gecko id darya-gold-bot@local, strict_min_version 128).
// Checks that the Firefox manifest grants exactly what the Chrome manifest grants. Run `npm run build` first.
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

if (!existsSync("dist/manifest.json")) throw new Error("run npm run build first");
const chrome = JSON.parse(readFileSync("dist/manifest.json", "utf8"));
const ff = JSON.parse(readFileSync("src/extension/static/manifest.firefox.json", "utf8"));
const same = (k) => JSON.stringify(chrome[k]) === JSON.stringify(ff[k]);
const errors = [];
for (const k of ["name", "version", "permissions", "optional_host_permissions", "host_permissions", "content_scripts", "action", "content_security_policy", "icons"]) if (!same(k)) errors.push(`Firefox manifest ${k} differs from the Chrome manifest`);
if (JSON.stringify(ff.background) !== JSON.stringify({ scripts: ["background.js"] })) errors.push("Firefox background must be { scripts: [background.js] }");
if (ff.browser_specific_settings?.gecko?.id !== "darya-gold-bot@local") errors.push("gecko id must be darya-gold-bot@local");
if (ff.browser_specific_settings?.gecko?.strict_min_version !== "128.0") errors.push("strict_min_version must be 128.0");
if ("service_worker" in (ff.background ?? {}) || "minimum_chrome_version" in ff || "version_name" in ff) errors.push("Chrome-only keys in the Firefox manifest");
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
rmSync("dist-firefox", { recursive: true, force: true });
cpSync("dist", "dist-firefox", { recursive: true });
writeFileSync("dist-firefox/manifest.json", JSON.stringify(ff, null, 2) + "\n");
console.log("firefox build ok → dist-firefox/ (same bundles as dist/, Firefox manifest)");
