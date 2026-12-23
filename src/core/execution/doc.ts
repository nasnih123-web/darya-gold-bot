/**
 * Persisted machine document (spec §12, §13, §21). Everything the trade state machine needs to
 * survive a refresh / service-worker restart: the state, the emergency lock, the (possibly
 * uncertain) position, the phantom-entry lock and the latched halt causes.
 */
import type { BotState } from "./state";
import { ALL_STATES } from "./state";
import type { PriceKind } from "../market-data/types";
import type { Side } from "../accounting/costs";

/** Halt causes that persist until a specific user action clears them (spec §21). */
export type LatchedCause = "POSITION_UNKNOWN" | "ENTRY_NOT_CONFIRMED" | "EXIT_NOT_CONFIRMED" | "STORAGE_ERROR" | "FINANCIAL_MISMATCH";
export const LATCHED_CAUSES: readonly LatchedCause[] = ["POSITION_UNKNOWN", "ENTRY_NOT_CONFIRMED", "EXIT_NOT_CONFIRMED", "STORAGE_ERROR", "FINANCIAL_MISMATCH"];

/** Outcome of asking the actuator to act. NOT_SENT = certainly nothing reached the page. */
export type ActuationStatus = "NOT_SENT" | "SENT" | "UNKNOWN";

/** Account numbers read from the page at one instant. null = not readable (never 0 by default). */
export interface AccountReading {
  readonly atUtcMs: number;
  readonly totalBalance: number | null;
  readonly portfolioValue: number | null;
  readonly blockedAmount: number | null;
  readonly margin: number | null;
}

export type ExitReason = "TAKE_PROFIT" | "STOP_LOSS" | "MAX_HOLD" | "MANUAL" | "EMERGENCY_MANUAL" | "EXTERNAL_CLOSE" | "CLOSED_WHILE_OFFLINE";

export interface CloseAttempt {
  readonly reason: ExitReason;
  readonly requestedAtUtcMs: number;
  readonly attempts: number;
  /** Last known outcome of the close request. PARTIAL / NO_EFFECT come from the page re-read. */
  readonly last: ActuationStatus | "PARTIAL" | "NO_EFFECT" | null;
  readonly deadlineUtcMs: number | null;
  readonly exitDisplayedPrice: number | null;
}

export interface Position {
  readonly tradeId: string;
  readonly signalId: string;
  readonly side: Side;
  readonly volume: number;
  readonly entryReason: string;
  readonly strategyVersion: string;
  readonly model: string;
  readonly dataQuality: readonly string[];
  readonly entryDisplayedPrice: number | null;
  readonly entryPriceKind: PriceKind;
  readonly bid: number | null;
  readonly ask: number | null;
  readonly before: AccountReading;
  readonly marginPerVolume: number;
  readonly expectedBlockedIncrease: number;
  readonly takeProfitToman: number;
  readonly stopLossToman: number;
  readonly estimatedCostToman: number;
  readonly entryRequestedAtUtcMs: number;
  readonly entryActuation: ActuationStatus | null;
  readonly confirmDeadlineUtcMs: number | null;
  readonly openedAtUtcMs: number | null;
  readonly afterOpen: AccountReading | null;
  readonly close: CloseAttempt | null;
  readonly contamination: readonly string[];
}

/** Set when an entry was NOT confirmed by the page; only «بررسی دوبارهٔ بازشدن از روی صفحه» clears it. */
export interface OpenCheckLock {
  readonly atUtcMs: number;
  readonly blockedBefore: number | null;
  readonly blockedSeen: number | null;
  readonly portfolioBefore: number | null;
  readonly portfolioSeen: number | null;
  /** The dropped (phantom) position, kept only so a late confirmation can be recognised. */
  readonly candidate: Position;
}

export interface MachineDoc {
  readonly state: BotState;
  readonly emergencyStop: boolean;
  readonly armedAtUtcMs: number | null;
  readonly position: Position | null;
  readonly openCheckLock: OpenCheckLock | null;
  readonly latched: readonly LatchedCause[];
  /** State the document was in when it was restored after a restart (null = live). */
  readonly restoredFrom: BotState | null;
  readonly lastTransition: { readonly from: BotState; readonly to: BotState; readonly atUtcMs: number; readonly cause: string } | null;
}

export const INITIAL_MACHINE: MachineDoc = {
  state: "STOPPED",
  emergencyStop: false,
  armedAtUtcMs: null,
  position: null,
  openCheckLock: null,
  latched: [],
  restoredFrom: null,
  lastTransition: null,
};

export function isMachineDoc(x: unknown): x is MachineDoc {
  if (typeof x !== "object" || x === null) return false;
  const m = x as Record<string, unknown>;
  const pos = m["position"];
  const lock = m["openCheckLock"];
  return (
    typeof m["state"] === "string" &&
    (ALL_STATES as readonly string[]).includes(m["state"]) &&
    typeof m["emergencyStop"] === "boolean" &&
    (m["armedAtUtcMs"] === null || typeof m["armedAtUtcMs"] === "number") &&
    (pos === null || (typeof pos === "object" && typeof (pos as Position).tradeId === "string" && typeof (pos as Position).volume === "number")) &&
    (lock === null || (typeof lock === "object" && typeof (lock as OpenCheckLock).candidate === "object")) &&
    Array.isArray(m["latched"]) &&
    (m["latched"] as unknown[]).every((c) => (LATCHED_CAUSES as readonly unknown[]).includes(c))
  );
}
