// Security assertions for the read-only phase: scan shipped source for any trading/click path.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import { READ_FIELDS } from "../extension/content/page-reader";
import manifest from "../extension/static/manifest.json";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === "tests" ? [] : files(p);
    return p.endsWith(".ts") ? [p] : [];
  });
}

const SRC = files("src");
const strip = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const FORBIDDEN: Array<[string, RegExp]> = [
  ["programmatic click", /\.click\s*\(/],
  ["dispatchEvent", /\bdispatchEvent\s*\(/],
  ["execCommand", /\bexecCommand\s*\(/],
  ["form submit", /\.(requestSubmit|submit)\s*\(/],
  ["synthetic input events", /new\s+(MouseEvent|PointerEvent|KeyboardEvent|InputEvent|TouchEvent)\s*\(/],
  ["programmatic focus", /\.focus\s*\(/],
  ["value write to site inputs", /\.value\s*=[^=]/],
  ["XMLHttpRequest", /\bXMLHttpRequest\b/],
  ["WebSocket", /\bWebSocket\b/],
  ["eval / Function", /\beval\s*\(|new\s+Function\s*\(/],
  ["password handling", /password/i],
  ["DaryaGold API endpoint", /daryagold\.com\/(api|v\d|graphql)/i],
];

describe("read-only phase: no trading path in shipped source", () => {
  it("found source files to scan", () => expect(SRC.length).toBeGreaterThan(10));
  for (const [name, re] of FORBIDDEN) {
    it(`no ${name}`, () => {
      const hits = SRC.filter((f) => {
        const code = strip(readFileSync(f, "utf8"));
        // url-guard rejects credentials in URLs; it reads u.password but never handles user passwords.
        if (name === "password handling" && f.endsWith("url-guard.ts")) return /password/i.test(code.replace(/u\.password\s*!==\s*""/g, ""));
        return re.test(code);
      });
      expect(hits).toEqual([]);
    });
  }

  it("network fetch exists only in the service worker and only to the public ounce API", () => {
    const withFetch = SRC.filter((f) => /\bfetch\s*\(/.test(strip(readFileSync(f, "utf8"))));
    expect(withFetch.map((f) => f.replace(/\\/g, "/"))).toEqual(["src/extension/background/service-worker.ts"]);
    const urls = SRC.flatMap((f) => strip(readFileSync(f, "utf8")).match(/https:\/\/[a-z0-9.-]+[^\s"'`]*/gi) ?? []);
    for (const u of urls) expect(u).toMatch(/^https:\/\/(api\.gold-api\.com\/price\/XAU|daryagold\.com)/);
  });

  it("read-field calibration contains no trade controls", () => {
    for (const f of READ_FIELDS) expect(f).not.toMatch(/buy|sell|volume|close|order/i);
  });

  it("trade-control selectors are only stored/validated: every use in the controller goes to validateControl/readVolume/storage", () => {
    const code = strip(readFileSync("src/extension/content/app.ts", "utf8"));
    const uses = code.split("\n").filter((l) => /this\.controls\b/.test(l));
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(l).toMatch(/validateControl|readVolume|KEYS\.controls|this\.controls = (ctl|\{ \.\.\.this\.controls)|this\.controls\[f\] &&|= \{ \.\.\.this\.controls \};|controls: ControlCalibration/);
    // Only controls.ts, hints.ts, app.ts and panel.ts know about control fields.
    const knows = SRC.filter((f) => /CONTROL_FIELDS|buyButton|sellButton|tradeCloseButton/.test(strip(readFileSync(f, "utf8")))).map((f) => f.replace(/\\/g, "/")).sort();
    expect(knows).toEqual(["src/extension/content/app.ts", "src/extension/content/controls.ts", "src/extension/content/hints.ts", "src/extension/panel/panel.ts"]);
  });

  it("the control validator exposes a status, never an element", () => {
    const code = strip(readFileSync("src/extension/content/controls.ts", "utf8"));
    expect(code).toMatch(/export function validateControl\([^)]*\): ControlStatus/);
    expect(code).not.toMatch(/export function \w+\([^)]*\): (Element|HTMLElement|HTMLButtonElement)/);
  });

  it("built bundle (if present) also has no click/dispatch", () => {
    for (const f of ["dist/content.js", "dist/background.js", "dist/popup.js"]) {
      if (!existsSync(f)) continue;
      const code = readFileSync(f, "utf8");
      expect(/\.click\s*\(/.test(code)).toBe(false);
      expect(/\bdispatchEvent\s*\(/.test(code)).toBe(false);
      expect(/\bexecCommand\s*\(/.test(code)).toBe(false);
    }
  });
});

describe("Phase 6: execution only through the PageActuator boundary, Noop in production", () => {
  it("the only PageActuator implementation outside src/tests is NoopActuator", () => {
    const impl = SRC.filter((f) => /implements\s+PageActuator/.test(strip(readFileSync(f, "utf8"))));
    expect(impl.map((f) => f.replace(/\\/g, "/"))).toEqual(["src/core/execution/actuator.ts"]);
    const code = strip(readFileSync("src/core/execution/actuator.ts", "utf8"));
    expect(code.match(/class \w+ implements PageActuator/g)).toEqual(["class NoopActuator implements PageActuator"]);
    expect(code).toMatch(/readonly canAct = false/);
  });
  it("production code never imports test fixtures", () => {
    for (const f of SRC) expect(strip(readFileSync(f, "utf8"))).not.toMatch(/from\s+["'][^"']*tests\//);
  });
  it("the content script wires only the NoopActuator", () => {
    const app = strip(readFileSync("src/extension/content/app.ts", "utf8"));
    expect(app).toMatch(/new NoopActuator\(\)/);
    expect(app).not.toMatch(/Fixture/);
  });
  it("trade engine, gate and state machine are DOM-free", () => {
    for (const f of ["engine.ts", "gate.ts", "state.ts", "doc.ts", "doc-store.ts", "actuator.ts", "trade-record.ts"]) {
      const code = strip(readFileSync(`src/core/execution/${f}`, "utf8"));
      expect(code).not.toMatch(/\bdocument\b|querySelector|HTMLElement|\bwindow\./);
    }
  });
});

describe("manifest safety", () => {
  it("MV3, minimal permissions, exact domain", () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.permissions).toEqual(["storage"]);
    expect(manifest.host_permissions).toEqual(["https://api.gold-api.com/*"]);
    expect(manifest.content_scripts).toHaveLength(1);
    expect(manifest.content_scripts[0]!.matches).toEqual(["https://daryagold.com/*"]);
    expect(manifest.content_scripts[0]!.all_frames).toBe(false);
    expect(manifest).not.toHaveProperty("externally_connectable");
    expect(manifest).not.toHaveProperty("web_accessible_resources");
    expect(manifest.content_security_policy.extension_pages).toBe("script-src 'self'; object-src 'none'");
  });
});
