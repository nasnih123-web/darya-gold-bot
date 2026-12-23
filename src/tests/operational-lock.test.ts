// Build-level operational lock (1.1 remediation §12): a panel tick / USER_DECLARED is never permission.
import { readFileSync, existsSync } from "node:fs";
import { JSDOM } from "jsdom";
import { hasFixtureMarker } from "../extension/content/fixture-marker";
import { currentLockStatus, evaluateLock, validatePermissionRecord, DEMO_SCOPE_URL, PERMISSION_SCHEMA } from "../core/execution/operational-lock";

const NOW = Date.UTC(2026, 11, 23, 8);
const VALID = {
  schema: PERMISSION_SCHEMA,
  issuer: "FIXTURE issuer (test only)",
  issuedOn: "2026-12-01",
  reference: "FIXTURE-REF-1",
  scope: { url: DEMO_SCOPE_URL, demoOnly: true, automatedClicks: true },
  documentSha256: "a".repeat(64),
  recordedBy: "FIXTURE",
  recordedOn: "2026-12-02",
};
const fixtureDoc = (meta: boolean) => new JSDOM(`<html><head>${meta ? '<meta name="dg-e2e-fixture" content="LOCAL-FIXTURE-NOT-DARYAGOLD">' : ""}</head><body></body></html>`).window.document;

describe("validatePermissionRecord", () => {
  it("accepts a complete record (FIXTURE values)", () => expect(validatePermissionRecord(VALID, NOW).ok).toBe(true));
  it.each([
    ["schema", { schema: "x" }],
    ["issuer", { issuer: "" }],
    ["issuedOn", { issuedOn: "1 Dec" }],
    ["reference", { reference: "" }],
    ["scope", { scope: { url: "https://daryagold.com/market/mazaneh", demoOnly: true, automatedClicks: true } }],
    ["scope", { scope: { url: DEMO_SCOPE_URL, demoOnly: false, automatedClicks: true } }],
    ["documentSha256", { documentSha256: "abc" }],
    ["issuedOn in the future", { issuedOn: "2027-06-01" }],
    ["validUntil expired", { validUntil: "2026-12-01" }],
  ])("rejects %s", (problem, patch) => {
    const v = validatePermissionRecord({ ...VALID, ...patch }, NOW);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.problems).toContain(problem);
  });
});

describe("evaluateLock", () => {
  it("no record ⇒ LOCKED with a Persian reason naming the missing document", () => {
    const s = evaluateLock({ record: null, e2eFixtureUnlock: false, nowUtcMs: NOW });
    expect(s).toMatchObject({ unlocked: false, mode: "LOCKED" });
    expect(s.reasonsFa[0]).toMatch(/WRITTEN_PERMISSION\.json/);
    expect(s.reasonsFa[0]).toMatch(/USER_DECLARED مجوز نیست/);
  });
  it("valid record ⇒ UNLOCKED_PERMISSION_RECORDED (still subject to every other gate)", () => {
    expect(evaluateLock({ record: VALID, e2eFixtureUnlock: false, nowUtcMs: NOW })).toMatchObject({ unlocked: true, mode: "UNLOCKED_PERMISSION_RECORDED" });
  });
  it("E2E build opens ONLY on a page with the local FIXTURE marker in <head>", () => {
    expect(evaluateLock({ record: null, e2eFixtureUnlock: true, fixtureMarkerPresent: hasFixtureMarker(fixtureDoc(true)), nowUtcMs: NOW }).unlocked).toBe(true);
    expect(evaluateLock({ record: null, e2eFixtureUnlock: true, fixtureMarkerPresent: hasFixtureMarker(fixtureDoc(false)), nowUtcMs: NOW }).unlocked).toBe(false);
    expect(evaluateLock({ record: null, e2eFixtureUnlock: true, nowUtcMs: NOW }).unlocked).toBe(false);
    const body = new JSDOM('<html><head></head><body><meta name="dg-e2e-fixture" content="LOCAL-FIXTURE-NOT-DARYAGOLD"></body></html>').window.document;
    expect(evaluateLock({ record: null, e2eFixtureUnlock: true, fixtureMarkerPresent: hasFixtureMarker(body), nowUtcMs: NOW }).unlocked).toBe(false);
  });
  it("the compiled status in an unbuilt (test) context is LOCKED", () => {
    expect(currentLockStatus(NOW, true).unlocked).toBe(false);
  });
});

describe("repository and bundle", () => {
  it("the repository carries NO permission record (owner has not recorded one) ⇒ production builds are locked", () => {
    expect(existsSync("permission/WRITTEN_PERMISSION.json")).toBe(false);
  });
  it("built production bundle (if present) embeds a null record and the E2E unlock = false", () => {
    if (!existsSync("dist/content.js")) return;
    const c = readFileSync("dist/content.js", "utf8");
    expect(c).not.toMatch(/__DG_PERMISSION_RECORD__|__DG_E2E_FIXTURE_UNLOCK__/);
    expect(c).not.toMatch(/dg-written-permission\/1","issuer/);
    expect(c).toMatch(/LOCAL-FIXTURE-NOT-DARYAGOLD/); // marker constant exists, but the unlock flag is compiled false
    expect(c).toMatch(/compiledE2eFixtureUnlock = \(\) => false;/);
    expect(c).toMatch(/const raw = true \? "null" : null;/);
  });
});
