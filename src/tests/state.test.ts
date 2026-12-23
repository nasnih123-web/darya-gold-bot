// Phase 6: every documented transition is allowed, every other one refused; restore mapping.
import { ALL_STATES, POSITION_STATES, TRANSITION_DOC, canTransition, restoreAfterRestart, transition, type BotState } from "../core/execution/state";

const EDGES: Array<[BotState, BotState]> = ALL_STATES.flatMap((f) => (Object.keys(TRANSITION_DOC[f]) as BotState[]).map((t) => [f, t] as [BotState, BotState]));

describe("transition table (spec §13)", () => {
  it("covers all 12 states and every state has a documented way out", () => {
    expect(ALL_STATES).toHaveLength(12);
    for (const s of ALL_STATES) expect(Object.keys(TRANSITION_DOC[s]).length).toBeGreaterThan(0);
    expect(EDGES.length).toBe(43);
  });
  it.each(EDGES)("allowed: %s → %s (documented trigger)", (f, t) => {
    expect(TRANSITION_DOC[f][t]!.length).toBeGreaterThan(5);
    expect(transition(f, t)).toEqual({ ok: true, state: t });
  });
  it("every undocumented pair is refused (12×12 matrix)", () => {
    let refused = 0;
    for (const f of ALL_STATES)
      for (const t of ALL_STATES) {
        if (f === t) {
          expect(canTransition(f, t)).toBe(true);
          continue;
        }
        const documented = TRANSITION_DOC[f][t] !== undefined;
        expect(transition(f, t).ok).toBe(documented);
        if (!documented) refused += 1;
      }
    expect(refused).toBe(12 * 11 - 43);
  });
  it("safety-critical non-edges", () => {
    // no entry without being armed; no OPEN without page confirmation; no silent drop of a position
    for (const f of ["STOPPED", "COLLECTING", "DRY_RUN", "HALTED"] as const) expect(canTransition(f, "ENTRY_PENDING")).toBe(false);
    expect(canTransition("ENTRY_PENDING", "OPEN")).toBe(false);
    expect(canTransition("ARMED_DEMO", "OPEN")).toBe(false);
    for (const f of POSITION_STATES) {
      expect(canTransition(f, "STOPPED")).toBe(false);
      expect(canTransition(f, "COLLECTING")).toBe(false);
      // Only a page-CONFIRMED close (blocked = 0) may return to DRY_RUN (afterClose default); never from an open/uncertain state.
      if (f !== "CLOSE_PENDING" && f !== "CLOSED_PENDING_CONFIRMATION") expect(canTransition(f, "DRY_RUN")).toBe(false);
    }
    for (const f of ["ENTRY_PENDING", "OPEN_PENDING_CONFIRMATION", "OPEN", "UNKNOWN", "RECOVERY_REQUIRED"] as const) expect(canTransition(f, "DRY_RUN")).toBe(false);
    expect(canTransition("UNKNOWN", "ARMED_DEMO")).toBe(false);
    expect(canTransition("RECOVERY_REQUIRED", "ARMED_DEMO")).toBe(false);
    expect(canTransition("CLOSE_PENDING", "OPEN")).toBe(false);
    expect(canTransition("HALTED", "ARMED_DEMO")).toBe(false);
  });
});

describe("restore after restart", () => {
  it.each([
    ["STOPPED", "STOPPED", false],
    ["HALTED", "HALTED", false],
    ["COLLECTING", "HALTED", false],
    ["DRY_RUN", "HALTED", false],
    ["ARMED_DEMO", "HALTED", false],
    ["ENTRY_PENDING", "RECOVERY_REQUIRED", true],
    ["OPEN_PENDING_CONFIRMATION", "RECOVERY_REQUIRED", true],
    ["OPEN", "RECOVERY_REQUIRED", true],
    ["CLOSE_PENDING", "RECOVERY_REQUIRED", true],
    ["CLOSED_PENDING_CONFIRMATION", "RECOVERY_REQUIRED", true],
    ["UNKNOWN", "RECOVERY_REQUIRED", true],
    ["RECOVERY_REQUIRED", "RECOVERY_REQUIRED", true],
  ] as const)("%s → %s (page check %s)", (from, to, check) => {
    const r = restoreAfterRestart(from);
    expect(r.state).toBe(to);
    expect(r.needsPageCheck).toBe(check);
  });
});
