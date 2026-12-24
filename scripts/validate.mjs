// Validates every JSON file, the manifest's safety properties, built JS syntax and referenced files.
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const errors = [];
const walk = (d) => readdirSync(d).flatMap((f) => {
  const p = join(d, f);
  if (["node_modules", ".git", "dist", "artifacts"].includes(f)) return [];
  return statSync(p).isDirectory() ? walk(p) : [p];
});
for (const f of walk(".").filter((p) => p.endsWith(".json"))) {
  try { JSON.parse(readFileSync(f, "utf8")); } catch (e) { errors.push(`invalid JSON: ${f}: ${e.message}`); }
}
const m = JSON.parse(readFileSync("dist/manifest.json", "utf8"));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const check = (cond, msg) => { if (!cond) errors.push(msg); };
check(m.manifest_version === 3, "manifest_version must be 3");
check(/^\d+(\.\d+){0,3}$/.test(m.version), `manifest version must be dotted integers: ${m.version}`);
check((m.version_name ?? m.version) === pkg.version, `manifest version_name ${m.version_name} != package version ${pkg.version}`);
check(pkg.version.startsWith(m.version), `package version ${pkg.version} does not start with manifest version ${m.version}`);
check(JSON.stringify(m.permissions) === JSON.stringify(["storage", "scripting", "activeTab"]), "permissions must be exactly [storage, scripting, activeTab]");
check(JSON.stringify(m.optional_host_permissions) === JSON.stringify(["https://*/*"]), "optional_host_permissions must be exactly [https://*/*] (requested per origin at runtime)");
check(!JSON.stringify(m.host_permissions).includes("<all_urls>") && !JSON.stringify(m.host_permissions).includes("*://*/*") && !JSON.stringify(m.host_permissions).includes("https://*/*"), "no broad host permission at install");
check(existsSync(join("dist", "generic-content.js")), "missing dist file: generic-content.js");
check(JSON.stringify(m.host_permissions) === JSON.stringify(["https://api.gold-api.com/*", "https://api.goldprice.dev/*", "https://api.tiingo.com/*", "https://www.okx.com/*", "https://talasanj.info/*"]), "host_permissions must be only the market-data APIs (ounce + reconnect snapshots)");
check(m.content_scripts?.length === 1 && JSON.stringify(m.content_scripts[0].matches) === JSON.stringify(["https://daryagold.com/*"]), "content script must match exactly https://daryagold.com/*");
check(m.content_scripts?.[0]?.all_frames === false, "content script must not run in all frames");
check(!("externally_connectable" in m) && !("web_accessible_resources" in m), "no externally_connectable / web_accessible_resources");
check(m.background?.service_worker === "background.js", "service worker must be background.js");
for (const f of [m.background.service_worker, ...m.content_scripts[0].js, m.action.default_popup]) check(existsSync(join("dist", f)), `missing dist file: ${f}`);
check(existsSync("dist/popup.js"), "missing dist file: popup.js");
for (const f of ["dist/content.js", "dist/popup.js"]) {
  try { execFileSync(process.execPath, ["--check", f]); } catch { errors.push(`syntax error in ${f}`); }
}
try { execFileSync(process.execPath, ["--input-type=module", "--check"], { input: readFileSync("dist/background.js") }); } catch { errors.push("syntax error in dist/background.js"); }
// 1.3.1: the version is visible (name, panel, popup) so several installed builds are told apart.
const verSrc = readFileSync("src/extension/version.ts", "utf8");
check(verSrc.includes(`EXT_VERSION = "${pkg.version}"`), `src/extension/version.ts EXT_VERSION must equal package version ${pkg.version}`);
check(typeof m.name === "string" && m.name.includes(pkg.version), `manifest name must contain the version ${pkg.version}: ${m.name}`);
check(readFileSync("dist/popup.html", "utf8").includes(pkg.version), "popup.html must show the version");
for (const size of ["16", "32", "48", "128"]) {
  const f = m.icons?.[size];
  check(typeof f === "string" && existsSync(join("dist", f)), `missing icon ${size}: ${f}`);
  if (typeof f === "string" && existsSync(join("dist", f))) {
    const b = readFileSync(join("dist", f));
    check(b.subarray(1, 4).toString() === "PNG" && b.readUInt32BE(16) === Number(size) && b.readUInt32BE(20) === Number(size), `icon ${f} must be a ${size}x${size} PNG`);
  }
  check(m.action?.default_icon?.[size] === f, `action.default_icon ${size} must equal icons ${size}`);
}
if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
console.log("validate ok: JSON, manifest safety properties, JS syntax, referenced files");
