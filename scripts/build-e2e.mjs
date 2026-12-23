// E2E build (never shipped): dist-e2e/ = the production dist/ with content.js built from
// e2e/entry/content-e2e.ts (adds only a FIXTURE signal source). Run `npm run build` first.
import { build } from "esbuild";
import { cpSync, rmSync, existsSync } from "node:fs";

if (!existsSync("dist/manifest.json")) throw new Error("run npm run build first");
rmSync("dist-e2e", { recursive: true, force: true });
cpSync("dist", "dist-e2e", { recursive: true });
// E2E only: the lock may open, but ONLY on a page carrying the local FIXTURE <meta> marker.
const define = { __DG_PERMISSION_RECORD__: JSON.stringify("null"), __DG_E2E_FIXTURE_UNLOCK__: "true", __DG_REAL_COPIER_RECORD__: JSON.stringify("null"), __DG_REAL_PAGE_CALIBRATION__: JSON.stringify("null"), __DG_COPIER_DEMO_CYCLES__: JSON.stringify("null") };
await build({ define, bundle: true, minify: false, sourcemap: false, target: "chrome116", legalComments: "none", logLevel: "info", entryPoints: ["e2e/entry/content-e2e.ts"], outfile: "dist-e2e/content.js", format: "iife" });
console.log("e2e build ok → dist-e2e/ (TEST ONLY, not packaged)");
