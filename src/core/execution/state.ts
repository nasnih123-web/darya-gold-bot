/**
 * Trade state machine — states and the COMPLETE transition table (spec §13). Every edge below is
 * the only way the state can change while running (self-transitions are no-ops); restoring
 * after a restart uses `restoreAfterRestart`, which never resumes an active or uncertain state
 * blindly. Each edge is listed with its trigger in TRANSITION_DOC and tested one by one.
 */
export type BotState =
  | "STOPPED"
  | "COLLECTING"
  | "DRY_RUN"
  | "ARMED_DEMO"
  | "ENTRY_PENDING"
  | "OPEN_PENDING_CONFIRMATION"
  | "OPEN"
  | "CLOSE_PENDING"
  | "CLOSED_PENDING_CONFIRMATION"
  | "UNKNOWN"
  | "HALTED"
  | "RECOVERY_REQUIRED";

export const ALL_STATES: readonly BotState[] = [
  "STOPPED",
  "COLLECTING",
  "DRY_RUN",
  "ARMED_DEMO",
  "ENTRY_PENDING",
  "OPEN_PENDING_CONFIRMATION",
  "OPEN",
  "CLOSE_PENDING",
  "CLOSED_PENDING_CONFIRMATION",
  "UNKNOWN",
  "HALTED",
  "RECOVERY_REQUIRED",
];

/** States in which a position exists or may exist on the page. Stop is refused in these; emergency keeps monitoring. */
export const POSITION_STATES: ReadonlySet<BotState> = new Set<BotState>(["ENTRY_PENDING", "OPEN_PENDING_CONFIRMATION", "OPEN", "CLOSE_PENDING", "CLOSED_PENDING_CONFIRMATION", "UNKNOWN", "RECOVERY_REQUIRED"]);

/** Edge → trigger (documentation and test oracle). */
export const TRANSITION_DOC: Readonly<Record<BotState, Readonly<Partial<Record<BotState, string>>>>> = {
  STOPPED: {
    COLLECTING: "user: شروع پایش",
    HALTED: "emergency stop / restore of an active state",
  },
  COLLECTING: {
    STOPPED: "user: توقف",
    DRY_RUN: "user: اجرای خشک",
    HALTED: "collection-blocking cause (page/price/demo) or emergency stop or leaving the page",
  },
  DRY_RUN: {
    COLLECTING: "user: only collect",
    STOPPED: "user: توقف",
    ARMED_DEMO: "user: explicit demo arm (typed acknowledgement)",
    HALTED: "latched halt cause / emergency / leaving the page",
  },
  ARMED_DEMO: {
    DRY_RUN: "user: disarm",
    STOPPED: "user: توقف",
    ENTRY_PENDING: "entry gate passed: baseline persisted, counter reserved",
    HALTED: "latched halt cause / emergency / leaving the page",
  },
  ENTRY_PENDING: {
    OPEN_PENDING_CONFIRMATION: "actuator: SENT",
    ARMED_DEMO: "actuator: NOT_SENT (certainly nothing reached the page) — counter released",
    HALTED: "actuator: NOT_SENT while emergency is active",
    UNKNOWN: "actuator: UNKNOWN / threw",
  },
  OPEN_PENDING_CONFIRMATION: {
    OPEN: "page: blocked amount increased by the expected margin",
    HALTED: "page: no blocked increase by the deadline — phantom dropped, counter restored, lock set",
    RECOVERY_REQUIRED: "page: increase that does not match volume/margin, or page unreadable at the deadline",
  },
  OPEN: {
    CLOSE_PENDING: "TP / SL / max hold / user close: close requested",
    RECOVERY_REQUIRED: "page: blocked changed to an unexpected non-zero value",
    HALTED: "page: blocked returned to 0 without our request (external close) — trade finalized",
  },
  CLOSE_PENDING: {
    CLOSED_PENDING_CONFIRMATION: "actuator: SENT",
    ARMED_DEMO: "page: blocked 0 (close confirmed) while armed, no emergency, setting afterClose = STAY_ARMED",
    DRY_RUN: "page: blocked 0 (close confirmed) while armed, no emergency, setting afterClose = DRY_RUN (default, owner decision pending)",
    HALTED: "page: blocked 0 (close confirmed) with emergency / not armed",
    RECOVERY_REQUIRED: "page: blocked increased",
  },
  CLOSED_PENDING_CONFIRMATION: {
    ARMED_DEMO: "page: blocked returned to 0 — trade finalized, still armed, setting afterClose = STAY_ARMED",
    DRY_RUN: "page: blocked returned to 0 — trade finalized, setting afterClose = DRY_RUN (default)",
    HALTED: "page: blocked returned to 0 — trade finalized, emergency active",
    CLOSE_PENDING: "page: blocked not 0 by the deadline (partial or no effect)",
    RECOVERY_REQUIRED: "page: blocked increased / page unreadable at the deadline",
  },
  UNKNOWN: {
    RECOVERY_REQUIRED: "automatic: an uncertain actuation is always escalated",
    OPEN: "page re-check: expected increase present",
    HALTED: "page re-check: no increase (flat) — counter restored",
  },
  RECOVERY_REQUIRED: {
    OPEN: "page re-check: position present and consistent",
    CLOSE_PENDING: "page re-check after restart from a close state: position still open",
    HALTED: "page re-check: flat (blocked = baseline / 0); a closed trade is finalized",
  },
  HALTED: {
    STOPPED: "user: توقف",
    COLLECTING: "user: شروع پایش (only without lock, latched cause or position)",
    RECOVERY_REQUIRED: "page re-check finds an unexpected position",
    OPEN: "user: «بررسی دوبارهٔ بازشدن از روی صفحه» finds the late-confirmed position",
  },
};

export type TransitionResult = { readonly ok: true; readonly state: BotState } | { readonly ok: false; readonly reason: string };

export function canTransition(from: BotState, to: BotState): boolean {
  return from === to || TRANSITION_DOC[from][to] !== undefined;
}

export function transition(from: BotState, to: BotState): TransitionResult {
  if (canTransition(from, to)) return { ok: true, state: to };
  return { ok: false, reason: `transition ${from} → ${to} not allowed` };
}

/**
 * Restore mapping after a refresh / browser close / service-worker stop. Nothing resumes blindly:
 *  - STOPPED / HALTED stay;
 *  - COLLECTING / DRY_RUN / ARMED_DEMO → HALTED (the user restarts; the demo arm is never restored);
 *  - every position-bearing or uncertain state → RECOVERY_REQUIRED, position kept, and the page is
 *    re-checked before anything else.
 */
export function restoreAfterRestart(persisted: BotState): { state: BotState; needsPageCheck: boolean; recovered: boolean } {
  if (persisted === "STOPPED" || persisted === "HALTED") return { state: persisted, needsPageCheck: false, recovered: false };
  if (persisted === "COLLECTING" || persisted === "DRY_RUN" || persisted === "ARMED_DEMO") return { state: "HALTED", needsPageCheck: false, recovered: true };
  return { state: "RECOVERY_REQUIRED", needsPageCheck: true, recovered: true };
}

/** Back-compat helper for a raw persisted value (unknown strings → STOPPED + recovered flag). */
export function restoreState(persisted: unknown): { state: BotState; recovered: boolean } {
  if (typeof persisted === "string" && (ALL_STATES as readonly string[]).includes(persisted)) {
    const r = restoreAfterRestart(persisted as BotState);
    return { state: r.state, recovered: r.recovered };
  }
  return { state: "STOPPED", recovered: persisted !== undefined && persisted !== null };
}
