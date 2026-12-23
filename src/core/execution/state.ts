/**
 * Bot state. The full state list of spec §13 is declared so storage schemas are stable,
 * but Phase 1 (read-only) only permits STOPPED / COLLECTING / HALTED. Any other target
 * state is rejected by `transition` until the trading phases implement and test them.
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

export const PHASE1_ALLOWED_STATES: ReadonlySet<BotState> = new Set<BotState>(["STOPPED", "COLLECTING", "HALTED"]);

const PHASE1_TRANSITIONS: Readonly<Record<string, readonly BotState[]>> = {
  STOPPED: ["COLLECTING"],
  COLLECTING: ["STOPPED", "HALTED"],
  HALTED: ["STOPPED", "COLLECTING"],
};

export type TransitionResult = { readonly ok: true; readonly state: BotState } | { readonly ok: false; readonly reason: string };

export function transition(from: BotState, to: BotState): TransitionResult {
  if (!PHASE1_ALLOWED_STATES.has(to)) return { ok: false, reason: `state ${to} is not available in the read-only phase` };
  if (from === to) return { ok: true, state: to };
  const allowed = PHASE1_TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) return { ok: false, reason: `transition ${from} → ${to} not allowed` };
  return { ok: true, state: to };
}

/** A persisted state that is not a Phase-1 state (e.g. written by a future version) is treated as RECOVERY input: STOPPED + flag. */
export function restoreState(persisted: unknown): { state: BotState; recovered: boolean } {
  if (persisted === "STOPPED" || persisted === "COLLECTING" || persisted === "HALTED") {
    // After a restart we never resume COLLECTING blindly: the page must be re-verified first.
    return { state: persisted === "COLLECTING" ? "HALTED" : persisted, recovered: persisted === "COLLECTING" };
  }
  return { state: "STOPPED", recovered: persisted !== undefined && persisted !== null };
}
