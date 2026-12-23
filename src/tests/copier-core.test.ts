// 1.3 TRADE COPIER — pure core: leader snapshot diff, follower policy (pre-flight, halt, no retry), latency, build locks.
import { LeaderTracker, type LeaderRow, type LeaderSnapshot } from "../core/copier/leader-tracker";
import { decide, EMPTY_FOLLOWER, halted, preflight, withCopy, liveCopies, type FollowerDoc } from "../core/copier/follower-policy";
import { breakdown, stat, summarize, type LatencyRecord } from "../core/copier/latency";
import { countDemoCycles, demoCopierLock, evaluateRealCopierLock, MIN_DEMO_CYCLES, currentRealCopierLock } from "../core/copier/copier-lock";

const row = (side: "BUY" | "SELL", volume: number, price: number, timeText: string, tp: number | null = null, sl: number | null = null): LeaderRow => ({ side, volume, price, timeText, tp, sl });
const snap = (rows: LeaderRow[], blocked: number | null, over: Partial<LeaderSnapshot> = {}): LeaderSnapshot => ({ atMs: 1, readable: true, problemFa: null, rows, blocked, orderTab: "QUICK", portfolioType: "UNIT", ...over });

describe("LeaderTracker", () => {
  it("baseline trades are never copied and their closes are never sent", () => {
    const t = new LeaderTracker("L");
    expect(t.update(snap([row("BUY", 1, 52700, "02:00")], 2_300_000))).toEqual([{ kind: "BASELINE", atMs: 1, leaderOpenAtStart: 1 }]);
    expect(t.update(snap([], 0))).toEqual([]);
  });
  it("new row ⇒ OPEN (with blocked increase); row gone ⇒ CLOSE; TP/SL change ⇒ MODIFY", () => {
    const t = new LeaderTracker("L");
    t.update(snap([], 0));
    const o = t.update(snap([row("SELL", 2, 52690, "02:01", 52600, 52800)], 4_600_000));
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ kind: "OPEN", blockedIncreased: true, trade: { id: "L-1", row: { side: "SELL", volume: 2, tp: 52600, sl: 52800 } } });
    const m = t.update(snap([row("SELL", 2, 52690, "02:01", 52610, 52800)], 4_600_000));
    expect(m[0]).toMatchObject({ kind: "MODIFY", before: { tp: 52600, sl: 52800 }, trade: { row: { tp: 52610 } } });
    const c = t.update(snap([], 0));
    expect(c[0]).toMatchObject({ kind: "CLOSE", blockedDecreased: true, trade: { id: "L-1" } });
  });
  it("two identical opens are two trades; one close removes exactly one", () => {
    const t = new LeaderTracker("L");
    t.update(snap([], 0));
    const r = row("BUY", 1, 52700, "02:00");
    expect(t.update(snap([r, r], 4_600_000)).map((e) => e.kind)).toEqual(["OPEN", "OPEN"]);
    expect(t.update(snap([r], 2_300_000)).map((e) => e.kind)).toEqual(["CLOSE"]);
    expect(t.open).toHaveLength(1);
  });
  it("a changed time text with unchanged blocked amount is the SAME trade (no close+open)", () => {
    const t = new LeaderTracker("L");
    t.update(snap([], 0));
    t.update(snap([row("BUY", 1, 52700, "1 دقیقه پیش")], 2_300_000));
    expect(t.update(snap([row("BUY", 1, 52700, "2 دقیقه پیش")], 2_300_000))).toEqual([]);
  });
  it("ambiguous swap (same side/volume, different price, blocked unchanged) ⇒ HALT, never a guess", () => {
    const t = new LeaderTracker("L");
    t.update(snap([], 0));
    t.update(snap([row("BUY", 1, 52700, "02:00")], 2_300_000));
    const e = t.update(snap([row("BUY", 1, 52705, "02:03")], 2_300_000));
    expect(e).toEqual([expect.objectContaining({ kind: "HALT", code: "LEADER_AMBIGUOUS_CHANGE" })]);
    expect(t.update(snap([], 0))).toEqual([]);
  });
  it("blind leader (table unreadable) while blocked changes ⇒ HALT", () => {
    const t = new LeaderTracker("L");
    t.update(snap([], 0));
    expect(t.update(snap([], 0, { readable: false, problemFa: "tab" }))).toEqual([]);
    expect(t.update(snap([], 2_300_000, { readable: false, problemFa: "tab" }))[0]).toMatchObject({ kind: "HALT", code: "LEADER_BLIND" });
  });
  it("carries the leader's order tab / portfolio type on OPEN", () => {
    const t = new LeaderTracker("L");
    t.update(snap([], 0));
    expect(t.update(snap([row("BUY", 1, 1, "x")], 1, { orderTab: "ORDER", portfolioType: "HALF_UNIT" }))[0]).toMatchObject({ orderTab: "ORDER", portfolioType: "HALF_UNIT" });
  });
});

describe("follower policy", () => {
  const ready: FollowerDoc = { ...EMPTY_FOLLOWER, status: "READY", session: "S" };
  const facts = { side: "BUY" as const, volume: 2, price: 52700, tp: 52800, sl: 52600 };
  const open = { kind: "OPEN" as const, leaderTradeId: "L-1", facts, leaderOrderTab: "QUICK" as const, leaderPortfolioType: "UNIT" as const, blockedIncreased: true };

  it("pre-flight: must start flat, on «سریع» + «یک واحدی», strategy idle, readiness clear", () => {
    expect(preflight({ followerOpenRows: 0, followerBlocked: 0, orderTab: "QUICK", portfolioType: "UNIT", strategyIdle: true, readinessFa: [] })).toEqual([]);
    const r = preflight({ followerOpenRows: 1, followerBlocked: 2_300_000, orderTab: "ORDER", portfolioType: "HALF_UNIT", strategyIdle: false, readinessFa: ["x"] });
    expect(r).toHaveLength(6);
  });
  it("OPEN while READY ⇒ OPEN with identical facts", () => expect(decide(ready, open)).toEqual({ action: "OPEN", leaderTradeId: "L-1", facts }));
  it("OPEN while not READY (e.g. BUSY or NEEDS_PREFLIGHT) ⇒ HALT", () => {
    expect(decide({ ...ready, status: "BUSY" }, open)).toMatchObject({ action: "HALT", code: "NOT_READY" });
    expect(decide({ ...ready, status: "NEEDS_PREFLIGHT" }, open)).toMatchObject({ action: "HALT" });
  });
  it("leader on «اوردر» or «نیم واحدی» ⇒ HALT", () => {
    expect(decide(ready, { ...open, leaderOrderTab: "ORDER" })).toMatchObject({ action: "HALT", code: "LEADER_TAB" });
    expect(decide(ready, { ...open, leaderPortfolioType: "HALF_UNIT" })).toMatchObject({ action: "HALT", code: "LEADER_PORTFOLIO_TYPE" });
  });
  it("duplicate OPEN for the same leader trade ⇒ HALT (never a second click)", () => {
    const d = withCopy(ready, "L-1", { facts, state: "OPEN" });
    expect(decide(d, open)).toMatchObject({ action: "HALT", code: "DUPLICATE_OPEN" });
  });
  it("MODIFY ⇒ HALT with a manual-edit request", () => expect(decide(ready, { kind: "MODIFY", leaderTradeId: "L-1", facts, before: { tp: null, sl: null } })).toMatchObject({ action: "HALT", code: "MODIFY_NOT_SUPPORTED" }));
  it("CLOSE of a copied OPEN trade ⇒ CLOSE; of an unknown/baseline trade ⇒ SKIP; of a closed copy ⇒ SKIP", () => {
    const d = withCopy(ready, "L-1", { facts, state: "OPEN" });
    expect(decide(d, { kind: "CLOSE", leaderTradeId: "L-1", facts, blockedDecreased: true })).toMatchObject({ action: "CLOSE" });
    expect(decide(d, { kind: "CLOSE", leaderTradeId: "L-9", facts, blockedDecreased: true })).toMatchObject({ action: "SKIP" });
    const c = withCopy(d, "L-1", { state: "CLOSED_BY_SITE" });
    expect(decide(c, { kind: "CLOSE", leaderTradeId: "L-1", facts, blockedDecreased: true })).toMatchObject({ action: "SKIP" });
  });
  it("CLOSE while the copy is still OPENING ⇒ HALT", () => {
    const d = withCopy(ready, "L-1", { facts, state: "OPENING" });
    expect(decide(d, { kind: "CLOSE", leaderTradeId: "L-1", facts, blockedDecreased: true })).toMatchObject({ action: "HALT" });
  });
  it("HALTED ignores everything (no click) and keeps the FIRST halt reason", () => {
    const h = halted(halted(ready, "A", "first", 1), "B", "second", 2);
    expect(h.halt).toMatchObject({ code: "A" });
    expect(decide(h, open)).toMatchObject({ action: "IGNORE" });
  });
  it("live copies are listed for the halt alert", () => {
    const d = withCopy(withCopy(ready, "L-1", { facts, state: "OPEN" }), "L-2", { facts, state: "CLOSED" });
    expect(liveCopies(d).map((c) => c.leaderTradeId)).toEqual(["L-1"]);
  });
});

describe("latency", () => {
  const t = { leaderDetectMs: 1000, leaderSentMs: 1002, relayInMs: 1003, relayOutMs: 1003.2, followerRecvMs: 1005, followerClickMs: 1020, followerConfirmMs: 1450 };
  it("breakdown", () => expect(breakdown(t)).toEqual({ detectToRelay: 3, relayHold: 0.2, relayToFollower: 1.8, followerPrepToClick: 15, detectToClick: 20, clickToConfirm: 430, detectToConfirm: 450 }));
  it("stats ignore failures and nulls", () => {
    expect(stat([3, 1, 2, null])).toEqual({ n: 3, median: 2, p95: 3, max: 3 });
    const recs: LatencyRecord[] = [
      { leaderEventId: "a", kind: "OPEN", result: "CONFIRMED", timing: t, label: "FIXTURE" },
      { leaderEventId: "b", kind: "OPEN", result: "FAILED", timing: { ...t, followerClickMs: 99999 }, label: "FIXTURE" },
    ];
    expect(summarize(recs).detectToClick).toEqual({ n: 1, median: 20, p95: 20, max: 20 });
  });
});

describe("copier build locks", () => {
  const now = Date.parse("2026-12-24T00:00:00Z");
  const rec = (copy: boolean) => ({ schema: "dg-written-permission/1", issuer: "DaryaGold support", issuedOn: "2026-12-20", reference: "TICKET-1", scope: { url: "https://daryagold.com/market/demo/mazaneh", demoOnly: true, automatedClicks: true, ...(copy ? { copyTradingOwnAccounts: true } : {}) }, documentSha256: "a".repeat(64), recordedBy: "owner", recordedOn: "2026-12-21" });
  it("DEMO: no record ⇒ locked", () => expect(demoCopierLock({ record: null, e2eFixtureUnlock: false, fixtureMarkerPresent: false, nowUtcMs: now }).unlocked).toBe(false));
  it("DEMO: a valid latency-bot record WITHOUT copy-trading scope ⇒ locked", () => {
    const s = demoCopierLock({ record: rec(false), e2eFixtureUnlock: false, fixtureMarkerPresent: false, nowUtcMs: now });
    expect(s.unlocked).toBe(false);
    expect(s.reasonsFa.join()).toMatch(/copyTradingOwnAccounts/);
  });
  it("DEMO: valid record with copy-trading scope ⇒ unlocked; E2E build only with the fixture marker", () => {
    expect(demoCopierLock({ record: rec(true), e2eFixtureUnlock: false, fixtureMarkerPresent: false, nowUtcMs: now }).unlocked).toBe(true);
    expect(demoCopierLock({ record: null, e2eFixtureUnlock: true, fixtureMarkerPresent: true, nowUtcMs: now }).unlocked).toBe(true);
    expect(demoCopierLock({ record: null, e2eFixtureUnlock: true, fixtureMarkerPresent: false, nowUtcMs: now }).unlocked).toBe(false);
  });
  it("REAL: locked in this build even when (a), (b), (c) are all present", () => {
    const realRec = { schema: "dg-real-copier-permission/1", issuer: "DaryaGold", reference: "REF-1", documentSha256: "b".repeat(64), scope: { realMarket: true, copyTradingAcrossOwnAccounts: true, automatedClicks: true } };
    const cal = { schema: "dg-real-page-calibration/1", pageUrl: "owner-provided", calibratedOn: "2026-12-30", controls: {} };
    const cycles = { schema: "dg-copier-demo-cycles/1", cycles: Array.from({ length: MIN_DEMO_CYCLES }, (_, i) => ({ leaderTradeId: `L-${i}`, label: "DEMO", openConfirmed: true, closeConfirmed: true })) };
    const s = evaluateRealCopierLock({ record: realRec, calibration: cal, demoCycles: cycles, nowUtcMs: now });
    expect(s.unlocked).toBe(false);
    expect(s.reasonsFa).toHaveLength(1);
    expect(s.reasonsFa[0]).toMatch(/هیچ کدی برای صفحهٔ بازار واقعی ندارد/);
  });
  it("REAL: lists every unmet condition; FIXTURE cycles never count", () => {
    const fixtureCycles = { schema: "dg-copier-demo-cycles/1", cycles: Array.from({ length: 50 }, (_, i) => ({ leaderTradeId: `L-${i}`, label: "FIXTURE", openConfirmed: true, closeConfirmed: true })) };
    expect(countDemoCycles(fixtureCycles)).toBe(0);
    expect(evaluateRealCopierLock({ record: null, calibration: null, demoCycles: fixtureCycles, nowUtcMs: now }).reasonsFa).toHaveLength(4);
  });
  it("REAL: this build's compiled lock is LOCKED", () => expect(currentRealCopierLock(now).unlocked).toBe(false));
});
