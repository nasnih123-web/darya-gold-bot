// Security assertions (1.0): page actions exist only in the gated DomPageActuator; static scan of source and bundle.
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

const ACTUATOR = "src/extension/content/dom-actuator.ts";
const rel = (f: string) => f.replace(/\\/g, "/");

/** Patterns that act on the page. Allowed ONLY in the gated click executor (dom-actuator.ts). */
const ACTING: Array<[string, RegExp]> = [
  ["programmatic click", /\.click\s*\(/],
  ["dispatchEvent", /\bdispatchEvent\s*\(/],
  ["synthetic Event constructors", /new\s+\w*Event\s*\(|\.Event\b/],
  ["native value setter", /getOwnPropertyDescriptor\([^)]*["']value["']\)/],
];
/** Patterns forbidden everywhere, including the executor. */
const FORBIDDEN: Array<[string, RegExp]> = [
  ["execCommand", /\bexecCommand\s*\(/],
  ["form submit", /\.(requestSubmit|submit)\s*\(/],
  ["programmatic focus", /\.focus\s*\(/],
  ["direct value write to site inputs", /\.value\s*=[^=]/],
  ["XMLHttpRequest", /\bXMLHttpRequest\b/],
  ["WebSocket", /\bnew\s+WebSocket\b/],
  ["eval / Function", /\beval\s*\(|new\s+Function\s*\(/],
  ["password handling", /password/i],
  ["DaryaGold API endpoint", /daryagold\.com\/(api|v\d|graphql)/i],
  // 1.2: OKX's public market-data REST path (/api/v5/market/index-tickers) is a data API, not a trading page.
  ["real (non-demo) market path", /(?<!\/api\/v5)\/market\/(?!demo\/mazaneh)[a-z]/i],
];

const act = strip(readFileSync(ACTUATOR, "utf8"));

/** Body of a class method / function `name(` … up to the next top-level member (good enough for our files). */
function body(code: string, signature: RegExp): string {
  const m = signature.exec(code);
  if (!m) return "";
  const i = code.indexOf("{", m.index);
  let depth = 0;
  for (let j = i; j < code.length; j++) {
    if (code[j] === "{") depth++;
    else if (code[j] === "}" && --depth === 0) return code.slice(i, j + 1);
  }
  return code.slice(i);
}

describe("shipped source: page actions only through the gated DomPageActuator", () => {
  it("found source files to scan", () => expect(SRC.length).toBeGreaterThan(10));
  for (const [name, re] of ACTING) {
    it(`${name}: only in ${ACTUATOR}`, () => {
      const hits = SRC.filter((f) => re.test(strip(readFileSync(f, "utf8")))).map(rel);
      expect(hits.filter((f) => f !== ACTUATOR)).toEqual([]);
    });
  }
  for (const [name, re] of FORBIDDEN) {
    it(`no ${name} anywhere`, () => {
      const hits = SRC.filter((f) => {
        const code = strip(readFileSync(f, "utf8"));
        // url-guard rejects credentials in URLs; it reads u.password but never handles user passwords.
        if (name === "password handling" && f.endsWith("url-guard.ts")) return /password/i.test(code.replace(/u\.password\s*!==\s*""/g, ""));
        // 1.1: WebSocket is allowed ONLY for external market-data providers (never DaryaGold), see below.
        if (name === "WebSocket" && (rel(f).startsWith("src/core/market-data/providers/") || rel(f).startsWith("src/core/market-data/fx/") || rel(f) === "src/extension/background/service-worker.ts" || rel(f) === "src/extension/background/feeds.ts")) return false;
        return re.test(code);
      });
      expect(hits).toEqual([]);
    });
  }

  it("exactly ONE click call site, inside the private fire()", () => {
    expect(act.match(/\.click\s*\(/g)).toHaveLength(1);
    expect(body(act, /private fire\(/)).toMatch(/el\.click\(\)/);
    expect(act.replace(body(act, /private fire\(/), "")).not.toMatch(/\.click\s*\(/);
  });
  it("fire() is called exactly four times: once each in requestEntry, requestClose and (1.3 copier) requestCopyOpen, requestCopyClose", () => {
    expect(act.match(/this\.fire\(/g)).toHaveLength(4);
    expect(body(act, /async requestEntry\(/).match(/this\.fire\(/g)).toHaveLength(1);
    expect(body(act, /async requestClose\(/).match(/this\.fire\(/g)).toHaveLength(1);
    expect(body(act, /async requestCopyOpen\(/).match(/this\.fire\(/g)).toHaveLength(1);
    expect(body(act, /async requestCopyClose\(/).match(/this\.fire\(/g)).toHaveLength(1);
  });
  it("1.3 requestCopyOpen: copier lock+readiness+page → one click per copy id → strategy idle → TP/SL meaning confirmed → سریع → یک واحدی → element → write units/TP/SL with read-back → independent units re-read → last page check + denylist → one click, in that order", () => {
    const b = body(act, /async requestCopyOpen\(/);
    const order = ["this.copierCheck()", "this.sentCopyOpens.has(", "this.d.strategyIdle", "copierTpSlConfirmed", 'tab !== "QUICK"', 'pt !== "UNIT"', "this.sideButton(", "this.writeInput(", "readVolume(", "const last = this.pageCheck()", "denyReason(btn.el)", "this.sentCopyOpens.add(", "this.fire("];
    const idx = order.map((t) => b.indexOf(t));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    expect(b).not.toMatch(/for\s*\(\s*let\s+attempt|while\s*\(/); // no retry loop
  });
  it("1.3 requestCopyClose: copier check → one click per copy id → row re-identified by side+volume+entry price → last page check + denylist → one click, in that order", () => {
    const b = body(act, /async requestCopyClose\(/);
    const order = ["this.copierCheck()", "this.sentCopyCloses.has(", "resolveTradeClose(", "const last = this.pageCheck()", "denyReason(el)", "this.sentCopyCloses.add(", "this.fire("];
    const idx = order.map((t) => b.indexOf(t));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    expect(body(act, /private copierCheck\(/)).toMatch(/this\.copierReadiness\(\)[\s\S]*this\.pageCheck\(\)/);
    expect(body(act, /copierReadiness\(\): string\[\]/)).toMatch(/this\.copierLock\(\)[\s\S]*isTradeCloseCalibration/);
  });
  it("requestEntry: common check → machine/armed/emergency → FRESH 10-condition gate → page volume → element → last page check + denylist → one click, in that order", () => {
    const b = body(act, /async requestEntry\(/);
    const order = ["this.commonCheck()", "this.sentEntries.has(", 'm.state !== "ENTRY_PENDING"', "m.armedAtUtcMs === null", "m.emergencyStop", "this.d.freshEntryGate(", "gate.checks.length !== 10", "readVolume(", "this.sideButton(", "const last = this.pageCheck()", "denyReason(btn.el)", "this.sentEntries.add(", "this.fire("];
    const idx = order.map((t) => b.indexOf(t));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
  });
  it("requestClose: common check → CLOSE_PENDING for this trade → one click per attempt → row re-identification → last page check + denylist → one click, in that order", () => {
    const b = body(act, /async requestClose\(/);
    const order = ["this.commonCheck()", 'm.state !== "CLOSE_PENDING"', "this.sentCloses.has(", "resolveTradeClose(", "const last = this.pageCheck()", "denyReason(el)", "this.sentCloses.add(", "this.fire("];
    const idx = order.map((t) => b.indexOf(t));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
  });
  it("commonCheck requires readiness (permission declaration + close calibration + controls) and the exact URL + site demo heading", () => {
    expect(body(act, /private commonCheck\(/)).toMatch(/this\.readiness\(\)[\s\S]*this\.pageCheck\(\)/);
    const pc = body(act, /private pageCheck\(/);
    expect(pc).toMatch(/checkUrl\(/);
    expect(pc).toMatch(/verifyDemo\(/);
    const rd = body(act, /readiness\(\): string\[\]/);
    expect(rd).toMatch(/ownerPermissionDeclared !== true/);
    expect(rd).toMatch(/isTradeCloseCalibration\(this\.d\.tradeClose\(\)\)/);
  });
  it("dispatchEvent / value setter only inside writeInput, which runs only in PRICE_LEVELS mode after the fresh gate, or (1.3) in requestCopyOpen after the copier checks", () => {
    const w = body(act, /private writeInput\(/);
    expect(act.match(/dispatchEvent\(/g)).toHaveLength(2);
    expect(w.match(/dispatchEvent\(/g)).toHaveLength(2);
    expect(act.match(/this\.writeInput\(/g)).toHaveLength(2);
    const b = body(act, /async requestEntry\(/);
    expect(b.match(/this\.writeInput\(/g)).toHaveLength(1);
    expect(b.indexOf("this.writeInput(")).toBeGreaterThan(b.indexOf("this.d.freshEntryGate("));
    expect(b).toMatch(/pageTpSlMode === "PRICE_LEVELS"\)[\s\S]*this\.writeInput\(/);
    const c = body(act, /async requestCopyOpen\(/);
    expect(c.match(/this\.writeInput\(/g)).toHaveLength(1);
    expect(c.indexOf("this.writeInput(")).toBeGreaterThan(c.indexOf("this.copierCheck()"));
  });
  it("the row-resolving function (returns an Element) is used only by the executor", () => {
    const users = SRC.filter((f) => /resolveTradeClose\b/.test(strip(readFileSync(f, "utf8")))).map(rel).sort();
    expect(users).toEqual(["src/extension/content/dom-actuator.ts", "src/extension/content/open-trades.ts"]);
  });
  it("the control validator exposes a status, never an element", () => {
    const code = strip(readFileSync("src/extension/content/controls.ts", "utf8"));
    expect(code).toMatch(/export function validateControl\([^)]*\): ControlStatus/);
    expect(code).not.toMatch(/export function \w+\([^)]*\): (Element|HTMLElement|HTMLButtonElement)/);
  });
  it("read-field calibration contains no trade controls", () => {
    for (const f of READ_FIELDS) expect(f).not.toMatch(/buy|sell|volume|close|order/i);
  });

  it("network fetch exists only in the service worker and only to the public ounce API", () => {
    const withFetch = SRC.filter((f) => /\bfetch\s*\(/.test(strip(readFileSync(f, "utf8"))));
    expect(withFetch.map(rel)).toEqual(["src/extension/background/service-worker.ts"]);
    const urls = SRC.flatMap((f) => strip(readFileSync(f, "utf8")).match(/https:\/\/[a-z0-9.-]+[^\s"'`]*/gi) ?? []);
    for (const u of urls) expect(u).toMatch(/^https:\/\/(api\.gold-api\.com\/price\/XAU|daryagold\.com|api\.goldprice\.dev\/v1\/prices\?symbol=XAU-USD-SPOT|api\.tiingo\.com\/tiingo\/fx\/top\?tickers=xauusd|goldprice\.dev\/(docs|methodology)|www\.tiingo\.com\/documentation|api\.navasan\.tech\/latest\/$|www\.okx\.com\/api\/v5\/market\/index-(tickers\?instId=XAU-USD|components\?index=XAU-USD)|talasanj\.info(\/api\/v1\/stream)?|talasanj\.info\/توسعه-دهندگان)/);
  });

  it("1.1: WebSocket only to the documented market-data endpoints, never to DaryaGold", () => {
    const wss = SRC.flatMap((f) => strip(readFileSync(f, "utf8")).match(/wss?:\/\/[a-z0-9.-]+[^\s"'`]*/gi) ?? []).filter((u) => u !== "ws://127.0.0.1:${p.port}/copier");
    for (const u of wss) expect(u).toMatch(/^wss:\/\/(api\.goldprice\.dev\/v1\/stream|api\.tiingo\.com\/fx|api\.wallex\.ir\/connection\/websocket|ws\.okx\.com:8443\/ws\/v5\/public)$/);
    // 1.3 TRADE COPIER: the ONLY plain ws:// URL is the loopback relay built from a validated pairing code (src/core/copier/pairing.ts).
    const plain = SRC.filter((f) => /\bws:\/\//.test(strip(readFileSync(f, "utf8")))).map(rel);
    expect(plain).toEqual(["src/core/copier/pairing.ts"]);
    // Exactly one place constructs sockets: the service worker's injected factory.
    const users = SRC.filter((f) => /\bnew\s+WebSocket\b/.test(strip(readFileSync(f, "utf8")))).map(rel);
    expect(users).toEqual(["src/extension/background/service-worker.ts"]);
  });

  it("built bundle (if present): exactly one click call site in content.js, none in background/popup; no execCommand", () => {
    if (!existsSync("dist/content.js")) return;
    const content = readFileSync("dist/content.js", "utf8");
    expect(content.match(/\.click\s*\(/g) ?? []).toHaveLength(1);
    expect(content.match(/\bdispatchEvent\s*\(/g) ?? []).toHaveLength(2);
    expect(/\bexecCommand\s*\(/.test(content)).toBe(false);
    for (const f of ["dist/background.js", "dist/popup.js"]) {
      if (!existsSync(f)) continue;
      const code = readFileSync(f, "utf8");
      expect(/\.click\s*\(/.test(code)).toBe(false);
      expect(/\bdispatchEvent\s*\(/.test(code)).toBe(false);
      expect(/\bexecCommand\s*\(/.test(code)).toBe(false);
    }
  });
});

describe("execution only through the PageActuator boundary", () => {
  it("PageActuator implementations: NoopActuator (actuator.ts) and DomPageActuator (dom-actuator.ts) only", () => {
    const impl = SRC.filter((f) => /implements\s+PageActuator/.test(strip(readFileSync(f, "utf8")))).map(rel).sort();
    expect(impl).toEqual(["src/core/execution/actuator.ts", ACTUATOR]);
    expect(strip(readFileSync("src/core/execution/actuator.ts", "utf8")).match(/class \w+ implements PageActuator/g)).toEqual(["class NoopActuator implements PageActuator"]);
    expect(act.match(/class \w+ implements PageActuator/g)).toEqual(["class DomPageActuator implements PageActuator"]);
  });
  it("DomPageActuator is constructed only in the content-script controller and handed only to the engine", () => {
    const ctor = SRC.filter((f) => /new DomPageActuator\(/.test(strip(readFileSync(f, "utf8")))).map(rel);
    expect(ctor).toEqual(["src/extension/content/app.ts"]);
    const app = strip(readFileSync("src/extension/content/app.ts", "utf8"));
    expect(app).not.toMatch(/Fixture/);
    expect(app).not.toMatch(/this\.actuator\.request(Entry|Close)\(/);
    expect(app).toMatch(/new TradeEngine\(\{[^}]*actuator: this\.actuator/);
  });
  it("1.3 copier controller: the actuator is used only by the FOLLOWER paths (doOpen/doClose), once each; never the latency-bot requests; the leader paths hold no actuator call", () => {
    const cp = strip(readFileSync("src/extension/content/copier.ts", "utf8"));
    expect(cp.match(/actuator\.requestCopyOpen\(/g)).toHaveLength(1);
    expect(cp.match(/actuator\.requestCopyClose\(/g)).toHaveLength(1);
    expect(cp).not.toMatch(/requestEntry\(|requestClose\(/);
    expect(body(cp, /private async doOpen\(/)).toMatch(/actuator\.requestCopyOpen\(/);
    expect(body(cp, /private async doClose\(/)).toMatch(/actuator\.requestCopyClose\(/);
    for (const sig of [/observeLeader\(\): LeaderEvent\[\]/, /private async emitLeader\(/, /snapshot\(\): LeaderSnapshot/, /private startLeader\(/]) expect(body(cp, sig)).not.toMatch(/actuator/);
    // the copier controller is constructed only by the content app, with the gated actuator
    expect(SRC.filter((f) => /new CopierController\(/.test(strip(readFileSync(f, "utf8")))).map(rel)).toEqual(["src/extension/content/app.ts"]);
  });
  it("the engine asks for an entry only in tryEnter, after the gate passed and ENTRY_PENDING (with counter) was persisted", () => {
    const eng = strip(readFileSync("src/core/execution/engine.ts", "utf8"));
    expect(eng.match(/actuator\.requestEntry\(/g)).toHaveLength(1);
    const b = body(eng, /private async tryEnter\(/);
    const i = [b.indexOf("if (!gate.ok)"), b.indexOf("if (dry)"), b.indexOf('this.go("ENTRY_PENDING"'), b.indexOf("actuator.requestEntry(")];
    expect(i.every((x) => x >= 0)).toBe(true);
    expect([...i].sort((x, y) => x - y)).toEqual(i);
    expect(eng.match(/actuator\.requestClose\(/g)).toHaveLength(1);
  });
  it("the TEST-ONLY signal source is injected only by the E2E entry, never by the production entry or bundle", () => {
    const users = SRC.filter((f) => /testSignalSource/.test(strip(readFileSync(f, "utf8")))).map(rel);
    expect(users).toEqual(["src/extension/content/app.ts"]);
    expect(strip(readFileSync("src/extension/content/main.ts", "utf8"))).not.toMatch(/testSignalSource|e2e/i);
    if (existsSync("dist/content.js")) expect(readFileSync("dist/content.js", "utf8")).not.toMatch(/data-e2e-signal|E2E FIXTURE/);
  });
  it("production code never imports test fixtures", () => {
    for (const f of SRC) expect(strip(readFileSync(f, "utf8"))).not.toMatch(/from\s+["'][^"']*tests\//);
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
    // 1.2: scripting + activeTab to inject the observation-only generic script into owner-added sites;
    // their host permission is OPTIONAL and requested per origin at runtime (never <all_urls> at install).
    expect(manifest.permissions).toEqual(["storage", "scripting", "activeTab"]);
    expect(manifest.optional_host_permissions).toEqual(["https://*/*"]);
    // 1.1: + the two REST hosts used ONLY for one snapshot after a WebSocket (re)connection (never polling).
    expect(manifest.host_permissions).toEqual(["https://api.gold-api.com/*", "https://api.goldprice.dev/*", "https://api.tiingo.com/*", "https://www.okx.com/*", "https://talasanj.info/*"]);
    expect(manifest.content_scripts).toHaveLength(1);
    expect(manifest.content_scripts[0]!.matches).toEqual(["https://daryagold.com/*"]);
    expect(manifest.content_scripts[0]!.all_frames).toBe(false);
    expect(manifest).not.toHaveProperty("externally_connectable");
    expect(manifest).not.toHaveProperty("web_accessible_resources");
    expect(manifest.content_security_policy.extension_pages).toBe("script-src 'self'; object-src 'none'");
  });
});
