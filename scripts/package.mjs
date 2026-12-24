// Packages the production build (dist/) for Chrome and Edge, Firefox (dist-firefox/), the source (git archive of HEAD), unpacks the
// two ZIPs for the E2E load test, copies the Persian docs and writes SHA256SUMS. Run `npm run build` first.
// Deterministic: every packaged file gets the same timestamp, and `zip -X` drops extra attributes.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const m = JSON.parse(readFileSync("dist/manifest.json", "utf8"));
const ver = m.version_name ?? m.version;
const OUT = "artifacts/release";
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const FIXED = new Date("2026-12-23T00:00:00Z");
const touchAll = (d) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) touchAll(p);
    utimesSync(p, FIXED, FIXED);
  }
};

function zipDir(srcDir, outZip) {
  touchAll(srcDir);
  rmSync(outZip, { force: true });
  const files = readdirSync(srcDir).sort();
  execFileSync("zip", ["-X", "-r", "-q", join(process.cwd(), outZip), ...files], { cwd: srcDir });
}

// Chrome and Edge: the same MV3 build. Edge (Chromium) accepts the identical manifest; a separate
// copy is produced so each store/installer gets its own file.
const stage = "artifacts/stage";
rmSync(stage, { recursive: true, force: true });
for (const target of ["chrome", "edge"]) {
  const dir = join(stage, target);
  cpSync("dist", dir, { recursive: true });
  zipDir(dir, join(OUT, `darya-gold-bot-${target}-${ver}.zip`));
}
// 1.3.1: Firefox — the same bundles with the separate Firefox manifest (scripts/build-firefox.mjs → dist-firefox/).
// The .xpi is a byte-identical copy of the ZIP: it is UNSIGNED, so release Firefox only accepts it as a
// temporary add-on (about:debugging); a permanent install needs Mozilla signing (owner action, not done).
if (!existsSync("dist-firefox/manifest.json")) throw new Error("run node scripts/build-firefox.mjs first (npm run package does)");
{
  const dir = join(stage, "firefox");
  cpSync("dist-firefox", dir, { recursive: true });
  zipDir(dir, join(OUT, `darya-gold-bot-firefox-${ver}.zip`));
  cpSync(join(OUT, `darya-gold-bot-firefox-${ver}.zip`), join(OUT, `darya-gold-bot-firefox-${ver}.xpi`));
}
// 1.3: the local trade-copier relay (single-file Node bundle + start scripts), built by scripts/build-relay.mjs.
if (!existsSync("dist-relay/copier-relay.cjs")) throw new Error("run node scripts/build-relay.mjs first (npm run package does)");
zipDir("dist-relay", join(OUT, `darya-gold-copier-relay-${ver}.zip`));
// Source: git archive of HEAD (only committed files).
const head = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
execFileSync("git", ["archive", "--format=zip", `--prefix=darya-gold-bot-${ver}/`, "-o", join(OUT, `darya-gold-bot-source-${ver}.zip`), "HEAD"]);
// Unpacked copies of the two ZIPs (for the E2E "packaged extension loads" test).
for (const target of ["chrome", "edge"]) {
  const u = join("artifacts/unpacked", target);
  rmSync(u, { recursive: true, force: true });
  mkdirSync(u, { recursive: true });
  execFileSync("unzip", ["-q", join(process.cwd(), OUT, `darya-gold-bot-${target}-${ver}.zip`)], { cwd: u });
}
// Persian docs.
const docs = [
  ["README.md", "README.fa.md"],
  ["docs/fa/INSTALL.fa.md", "INSTALL.fa.md"],
  ["docs/fa/USER_GUIDE.fa.md", "USER_GUIDE.fa.md"],
  ["docs/reports/FINAL_TEST_REPORT.md", "FINAL_TEST_REPORT.fa.md"],
  ["docs/reports/LIMITS_AND_RISKS.md", "LIMITS_AND_RISKS.fa.md"],
  ["docs/reports/MULTISITE_REALTIME.md", "MULTISITE_REALTIME.fa.md"],
  ["docs/reports/REAL_PAGE_OBSERVATION_2026-12-24.md", "REAL_PAGE_OBSERVATION_2026-12-24.fa.md"],
  ["docs/COPIER.fa.md", "COPIER.fa.md"],
  ["docs/FIREFOX.fa.md", "FIREFOX.fa.md"],
  ["docs/reports/TRADE_COPIER.md", "TRADE_COPIER.md"],
];
for (const [src, dst] of docs) if (existsSync(src)) cpSync(src, join(OUT, dst));
const sums = readdirSync(OUT).filter((f) => f !== "SHA256SUMS").sort().map((f) => `${createHash("sha256").update(readFileSync(join(OUT, f))).digest("hex")}  ${f}`);
writeFileSync(join(OUT, "SHA256SUMS"), sums.join("\n") + "\n");
writeFileSync(join(OUT, "BUILD_INFO.txt"), `version ${ver}\ncommit ${head}\nmanifest_version ${m.manifest_version}\n`);
console.log(`package ok → ${OUT}\n${sums.join("\n")}`);
