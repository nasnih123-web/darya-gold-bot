// Bundles the extension into dist/ with esbuild and copies static files.
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });
const common = { bundle: true, minify: false, sourcemap: false, target: "chrome116", legalComments: "none", logLevel: "info" };
await build({ ...common, entryPoints: ["src/extension/content/main.ts"], outfile: "dist/content.js", format: "iife" });
await build({ ...common, entryPoints: ["src/extension/background/service-worker.ts"], outfile: "dist/background.js", format: "esm" });
await build({ ...common, entryPoints: ["src/extension/popup/popup.ts"], outfile: "dist/popup.js", format: "iife" });
cpSync("src/extension/static/manifest.json", "dist/manifest.json");
cpSync("src/extension/static/popup.html", "dist/popup.html");
console.log("build ok → dist/");
