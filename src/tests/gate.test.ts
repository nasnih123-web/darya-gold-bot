// Phase 6: the ten pre-actuation conditions (§4), each fail-closed, and the §21 halt causes.
import { AbnormalMarketDetector, GATE_IDS, entryHaltCauses, evaluateEntryGate, type GateInputs, type PageSnapshot } from "../core/execution/gate";
import { INITIAL_MACHINE, type MachineDoc } from "../core/execution/doc";
import { DocStore } from "../core/execution/doc-store";
import { RiskBook, type RiskView } from "../core/risk/book";
import { MemoryExecRepo } from "../storage/exec-repo";

const T = Date.UTC(2026, 11, 23, 7, 0, 0);
const SNAP: PageSnapshot = {
  atUtcMs: T,
  hostOk: true,
  pathOk: true,
  demoVerified: true,
  priceStatus: "OK",
  price: 52_700,
  msSincePriceSeen: 1_000,
  totalBalance: 999_000_000,
  portfolioValue: 100_000_000,
  blockedAmount: 0,
  margin: 2_300_000,
  pageVolume: 2,
  displayedSpreadLines: 3,
  lineValue: 23_000,
  ounceFreshness: "FRESH",
  portfolioType: "UNIT",
  orderTab: "QUICK",
};
const ARMED: MachineDoc = { ...INITIAL_MACHINE, state: "ARMED_DEMO", armedAtUtcMs: T };

async function riskFor(snap: PageSnapshot, patch: Parameters<RiskBook["updateSettings"]>[0] = {}): Promise<RiskView> {
  const store = new DocStore(new MemoryExecRepo(), () => T);
  await store.load(null);
  const rb = new RiskBook(store, () => T, () => undefined);
  await rb.updateSettings({ marginIsPerUnitConfirmed: true, ...patch }, "t");
  await rb.tickClock();
  return rb.view(snap, 12, 23_000);
}

async function inputs(over: Partial<GateInputs> = {}, snapPatch: Partial<PageSnapshot> = {}, settings: Parameters<RiskBook["updateSettings"]>[0] = {}): Promise<GateInputs> {
  const snap = { ...SNAP, ...snapPatch };
  return {
    snap,
    machine: ARMED,
    risk: await riskFor(snap, settings),
    signal: { id: "s", direction: "BUY", expectedNetLines: 20, expiresAtUtcMs: T + 30_000, reason: "FIXTURE", autoTradeEligible: true },
    storageError: false,
    abnormalMarket: false,
    priceSilenceLimitMs: 120_000,
    tomanPerLinePerVolume: 23_000,
    nowUtcMs: T,
    ...over,
  };
}

describe("entry gate — all ten conditions", () => {
  it("baseline FIXTURE passes all ten", async () => {
    const g = evaluateEntryGate(await inputs());
    expect(g.checks.map((c) => c.id)).toEqual(GATE_IDS);
    expect(g.failed).toEqual([]);
    expect(g.ok).toBe(true);
  });

  const cases: Array<[string, string, () => Promise<GateInputs>]> = [
    ["G1_DOMAIN", "wrong host", () => inputs({}, { hostOk: false })],
    ["G2_PATH", "wrong path", () => inputs({}, { pathOk: false })],
    ["G3_DEMO_SIGN", "demo sign missing", () => inputs({}, { demoVerified: false })],
    ["G4_PRICE", "dash price", () => inputs({}, { priceStatus: "DASH", price: null })],
    ["G4_PRICE", "silent price feed", () => inputs({}, { msSincePriceSeen: 200_000 })],
    ["G4_PRICE", "unknown price age", () => inputs({}, { msSincePriceSeen: null })],
    ["G5_ACCOUNT", "margin unreadable", () => inputs({}, { margin: null })],
    ["G5_ACCOUNT", "portfolio unreadable", () => inputs({}, { portfolioValue: null })],
    ["G5_ACCOUNT", "margin semantics not confirmed", () => inputs({}, {}, { marginIsPerUnitConfirmed: false })],
    ["G5_ACCOUNT", "page line value disagrees with the cost model", () => inputs({}, { lineValue: 46_000 })],
    ["G5_ACCOUNT", "«نوع پرتفو» نیم واحدی (meaning not confirmed)", () => inputs({}, { portfolioType: "HALF_UNIT" })],
    ["G5_ACCOUNT", "«نوع پرتفو» unknown", () => inputs({}, { portfolioType: "UNKNOWN" })],
    ["G7_VOLUME_MATCH", "«ثبت سفارش» tab «اوردر»", () => inputs({}, { orderTab: "ORDER" })],
    ["G7_VOLUME_MATCH", "«ثبت سفارش» tab unknown", () => inputs({}, { orderTab: "UNKNOWN" })],
    ["G6_POSITION_KNOWN", "blocked amount not zero", () => inputs({}, { blockedAmount: 2_300_000 })],
    ["G6_POSITION_KNOWN", "not armed (dry run)", () => inputs({ machine: { ...ARMED, state: "DRY_RUN" } })],
    ["G6_POSITION_KNOWN", "phantom lock present", () => inputs({ machine: { ...ARMED, openCheckLock: { atUtcMs: T, blockedBefore: 0, blockedSeen: 0, portfolioBefore: 1, portfolioSeen: 1, candidate: {} as never } } })],
    ["G6_POSITION_KNOWN", "latched cause", () => inputs({ machine: { ...ARMED, latched: ["EXIT_NOT_CONFIRMED"] } })],
    ["G6_POSITION_KNOWN", "storage error", () => inputs({ storageError: true })],
    ["G7_VOLUME_MATCH", "page volume differs", () => inputs({}, { pageVolume: 1 })],
    ["G7_VOLUME_MATCH", "page volume unreadable", () => inputs({}, { pageVolume: null })],
    ["G8_OUNCE", "stale ounce", () => inputs({}, { ounceFreshness: "STALE" })],
    ["G8_OUNCE", "aging ounce", () => inputs({}, { ounceFreshness: "AGING" })],
    ["G9_NET_EDGE", "no signal", () => inputs({ signal: null })],
    ["G9_NET_EDGE", "expired signal", () => inputs({ nowUtcMs: T + 31_000 })],
    ["G9_NET_EDGE", "edge below minimum", async () => ({ ...(await inputs()), signal: { id: "s", direction: "BUY", expectedNetLines: 1, expiresAtUtcMs: T + 30_000, reason: "x", autoTradeEligible: true } })],
    ["G9_NET_EDGE", "no-FX / prior-only signal (autoTradeEligible=false)", async () => ({ ...(await inputs()), signal: { id: "s", direction: "BUY", expectedNetLines: 40, expiresAtUtcMs: T + 30_000, reason: "x", autoTradeEligible: false } })],
    ["G10_RISK", "emergency stop", () => inputs({ machine: { ...ARMED, emergencyStop: true } })],
    ["G10_RISK", "abnormal market", () => inputs({ abnormalMarket: true })],
  ];
  it.each(cases)("%s fails alone: %s", async (id, _why, mk) => {
    const g = evaluateEntryGate(await mk());
    expect(g.ok).toBe(false);
    expect(g.failed).toContain(id);
  });

  it("G10 fails on TP/SL not above cost and on the daily cap; G5/G7/G10 on the §10 example (1M portfolio)", async () => {
    const base = await inputs();
    const r = base.risk!;
    expect(evaluateEntryGate({ ...base, risk: { ...r, tpsl: { ...r.tpsl, status: "BLOCKED", entryAllowed: false } } }).failed).toEqual(["G10_RISK"]);
    expect(evaluateEntryGate({ ...base, risk: { ...r, daily: ["DAILY_TRADE_CAP"] } }).failed).toEqual(["G10_RISK"]);
    const small = await inputs({}, { portfolioValue: 1_000_000, totalBalance: 999_000_000, pageVolume: 1 });
    const g = evaluateEntryGate(small);
    expect(g.failed).toEqual(expect.arrayContaining(["G7_VOLUME_MATCH", "G9_NET_EDGE", "G10_RISK"]));
  });

  it("missing snapshot or risk view fails closed", async () => {
    const g = evaluateEntryGate({ ...(await inputs()), snap: null, risk: null });
    for (const id of GATE_IDS) expect(g.failed).toContain(id);
  });

  it("an exception during evaluation fails every condition", async () => {
    const bad = { ...(await inputs()), machine: null as unknown as MachineDoc };
    const g = evaluateEntryGate(bad);
    expect(g.failed).toEqual(GATE_IDS);
  });

  it("an enabled close button is never evidence of anything", async () => {
    const a = evaluateEntryGate(await inputs({}, { closeButtonEnabled: true }));
    const b = evaluateEntryGate(await inputs({}, { closeButtonEnabled: false }));
    expect(a.failed).toEqual(b.failed);
  });
});

describe("§21 entry-halt causes", () => {
  const base = { snap: SNAP, machine: ARMED, storageError: false, abnormalMarket: false, allowedVolume: 2, priceSilenceLimitMs: 120_000 };
  it("none on the healthy FIXTURE", () => expect(entryHaltCauses(base)).toEqual([]));
  it.each([
    ["PRICE_INVALID", { snap: { ...SNAP, priceStatus: "INVALID" as const, price: null } }],
    ["OUNCE_STALE", { snap: { ...SNAP, ounceFreshness: "STALE" as const } }],
    ["DOM_UNAVAILABLE", { snap: { ...SNAP, priceStatus: "MISSING" as const } }],
    ["DOM_UNAVAILABLE", { snap: null }],
    ["PAGE_CHANGED", { snap: { ...SNAP, pathOk: false } }],
    ["ACCOUNT_UNAVAILABLE", { snap: { ...SNAP, blockedAmount: null } }],
    ["VOLUME_MISMATCH", { snap: { ...SNAP, pageVolume: 3 } }],
    ["POSITION_UNKNOWN", { machine: { ...ARMED, state: "RECOVERY_REQUIRED" as const } }],
    ["ENTRY_NOT_CONFIRMED", { machine: { ...ARMED, latched: ["ENTRY_NOT_CONFIRMED" as const] } }],
    ["EXIT_NOT_CONFIRMED", { machine: { ...ARMED, latched: ["EXIT_NOT_CONFIRMED" as const] } }],
    ["STORAGE_ERROR", { storageError: true }],
    ["FINANCIAL_MISMATCH", { machine: { ...ARMED, latched: ["FINANCIAL_MISMATCH" as const] } }],
    ["ABNORMAL_MARKET", { abnormalMarket: true }],
    ["EMERGENCY_STOP", { machine: { ...ARMED, emergencyStop: true } }],
  ] as const)("%s", (cause, patch) => {
    expect(entryHaltCauses({ ...base, ...patch } as typeof base)).toContain(cause);
  });
});

describe("abnormal market detector (heuristic)", () => {
  it("flags a large jump within the window and holds the flag; flags an extreme displayed spread", () => {
    const d = new AbnormalMarketDetector({ maxJumpLines: 150, jumpWindowMs: 10_000, maxSpreadLines: 30, holdMs: 60_000 });
    expect(d.observe({ ...SNAP, atUtcMs: T })).toBe(false);
    expect(d.observe({ ...SNAP, atUtcMs: T + 2_000, price: 52_700 + 200 })).toBe(true);
    expect(d.observe({ ...SNAP, atUtcMs: T + 30_000, price: 52_900 })).toBe(true);
    expect(d.observe({ ...SNAP, atUtcMs: T + 70_000, price: 52_905 })).toBe(false);
    expect(d.observe({ ...SNAP, atUtcMs: T + 80_000, price: 52_905, displayedSpreadLines: 40 })).toBe(true);
    expect(d.reason).toMatch(/اسپرد/);
  });
  it("a slow drift is not abnormal", () => {
    const d = new AbnormalMarketDetector();
    for (let i = 0; i < 20; i++) expect(d.observe({ ...SNAP, atUtcMs: T + i * 20_000, price: 52_700 + i * 100 })).toBe(false);
  });
});
