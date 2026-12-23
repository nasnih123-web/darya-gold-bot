// Bundles the extension into dist/ with esbuild and copies static files.
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });
// Build-level operational lock (src/core/execution/operational-lock.ts): the written-permission record is
// embedded at build time; no file ⇒ null ⇒ every operational click refused. The runtime validates it again.
const PERMISSION_FILE = "permission/WRITTEN_PERMISSION.json";
let permission = "null";
if (existsSync(PERMISSION_FILE)) {
  const text = readFileSync(PERMISSION_FILE, "utf8");
  JSON.parse(text); // fail the build on malformed JSON rather than silently locking
  permission = text;
  console.log(`permission record found: ${PERMISSION_FILE} (validated again at runtime)`);
} else console.log("no permission record: operational clicking is LOCKED in this build");
const define = { __DG_PERMISSION_RECORD__: JSON.stringify(permission), __DG_E2E_FIXTURE_UNLOCK__: "false" };
const common = { define, bundle: true, minify: false, sourcemap: false, target: "chrome116", legalComments: "none", logLevel: "info" };
await build({ ...common, entryPoints: ["src/extension/content/main.ts"], outfile: "dist/content.js", format: "iife" });
// 1.2: generic-site observer (owner-added sites, injected at runtime per granted origin). No click code.
await build({ ...common, entryPoints: ["src/extension/generic/generic-main.ts"], outfile: "dist/generic-content.js", format: "iife" });
await build({ ...common, entryPoints: ["src/extension/background/service-worker.ts"], outfile: "dist/background.js", format: "esm" });
await build({ ...common, entryPoints: ["src/extension/popup/popup.ts"], outfile: "dist/popup.js", format: "iife" });
cpSync("src/extension/static/manifest.json", "dist/manifest.json");
cpSync("src/extension/static/popup.html", "dist/popup.html");
console.log("build ok → dist/");
