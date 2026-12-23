/**
 * Page actuation boundary (spec §12–§14). The trade engine never touches the DOM: every request
 * to act on the page goes through this interface, and the engine treats the answer
 * conservatively (only a page re-read can confirm anything).
 *
 * Implementations:
 *  - `NoopActuator` (here): never acts, always NOT_SENT. Used by tests and as the safe fallback.
 *  - `DomPageActuator` (src/extension/content/dom-actuator.ts, Phase 7): the ONLY code in the
 *    product allowed to click. It re-checks every gate itself, immediately before the click, and
 *    answers NOT_SENT whenever any check fails. The safety tests assert that no other file contains
 *    a click/dispatch/value-write and that the bundle has exactly one click call site.
 * The fixture double used by the engine tests lives in src/tests/fixtures and only mutates a
 * fixture account model.
 */
import type { Side } from "../accounting/costs";
import type { ActuationStatus } from "./doc";

export interface EntryRequest {
  readonly tradeId: string;
  readonly side: Side;
  readonly volume: number;
}

export interface CloseRequest {
  readonly tradeId: string;
  readonly side: Side;
  readonly volume: number;
}

export interface ActuationResult {
  /** NOT_SENT = certainly nothing reached the page; SENT = request delivered (NOT a confirmation); UNKNOWN = cannot tell. */
  readonly status: ActuationStatus;
  readonly detail: string;
}

export interface PageActuator {
  /** Stable identifier shown in the panel and stored with every trade. */
  readonly id: string;
  /** false ⇒ the panel labels every demo action as not enabled. */
  readonly canAct: boolean;
  /** Static reasons why this actuator cannot act at all (e.g. permission not declared, close button not calibrated). Non-empty ⇒ arming is refused. */
  readiness?(): readonly string[];
  requestEntry(r: EntryRequest): Promise<ActuationResult>;
  requestClose(r: CloseRequest): Promise<ActuationResult>;
}

export const NOOP_DETAIL_FA = "اجراکنندهٔ کلیک وصل نیست";

/** Does nothing, ever (tests and safe fallback). */
export class NoopActuator implements PageActuator {
  readonly id = "noop-phase6";
  readonly canAct = false;
  async requestEntry(): Promise<ActuationResult> {
    return { status: "NOT_SENT", detail: NOOP_DETAIL_FA };
  }
  async requestClose(): Promise<ActuationResult> {
    return { status: "NOT_SENT", detail: NOOP_DETAIL_FA };
  }
}
