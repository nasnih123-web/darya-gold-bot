// Packs dist/ into artifacts/darya-gold-bot-<version>.zip using the system zip tool.
import { readFileSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
const { version } = JSON.parse(readFileSync("dist/manifest.json", "utf8"));
mkdirSync("artifacts", { recursive: true });
const out = `../artifacts/darya-gold-bot-${version}.zip`;
rmSync(out.slice(3), { force: true });
execFileSync("zip", ["-r", "-X", out, "."], { cwd: "dist", stdio: "inherit" });
console.log(`zip ok → ${out.slice(3)}`);
