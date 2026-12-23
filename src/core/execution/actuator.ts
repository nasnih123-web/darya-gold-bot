/**
 * Page actuation boundary (spec §12–§14). The trade engine never touches the DOM: every request
 * to act on the page goes through this interface, and the engine treats the answer
 * conservatively (only a page re-read can confirm anything).
 *
 * PHASE 6: the ONLY production implementation is `NoopActuator`, which never acts and always
 * answers NOT_SENT. A real click executor is Phase 7 and does not exist in this codebase; the
 * safety tests assert that no other implementation exists outside src/tests and that the shipped
 * bundle contains no click/dispatch call. The fixture double used by the tests lives in
 * src/tests/fixtures and only mutates a fixture account model.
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
  /** false ⇒ the panel labels every demo action as not yet enabled (Phase 7). */
  readonly canAct: boolean;
  requestEntry(r: EntryRequest): Promise<ActuationResult>;
  requestClose(r: CloseRequest): Promise<ActuationResult>;
}

export const NOOP_DETAIL_FA = "اجرای دمو هنوز فعال نشده (فاز ۷)";

/** Production actuator in Phase 6: does nothing, ever. */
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
