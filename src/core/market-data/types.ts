/**
 * Market data model. Every sample carries UTC epoch milliseconds.
 * Price kinds are explicit (spec §7.1): no unlabeled mix of prices is allowed.
 */
export type PriceKind = "BID" | "ASK" | "MID" | "DISPLAYED_INDICATIVE" | "EXECUTABLE";

/** Result status when reading one numeric field from the page. */
export type FieldStatus =
  | "OK"
  | "NOT_CALIBRATED"
  | "MISSING" // selector matched nothing
  | "AMBIGUOUS" // selector matched more than one element
  | "INSIDE_EXTENSION" // matched an element owned by this extension
  | "DASH" // the site shows a dash / placeholder instead of a value
  | "INVALID"; // text present but not a single valid number

export interface FieldRead {
  readonly status: FieldStatus;
  readonly value: number | null;
  readonly rawText: string | null;
  readonly selector: string | null;
}

/** One observed change of the mazaneh price on the page. */
export interface MazanehSample {
  readonly tsUtcMs: number; // when the change was observed in the page (performance-corrected wall clock)
  readonly price: number;
  readonly kind: PriceKind;
  readonly selector: string;
  readonly seq: number; // monotonically increasing per page session
}

/** One quote from the ounce provider. */
export interface OunceQuote {
  readonly sourceId: string;
  readonly sourceName: string;
  readonly price: number;
  readonly kind: PriceKind;
  readonly bid: number | null;
  readonly ask: number | null;
  /** Provider publication time (from the payload). null if the payload has no valid timestamp. */
  readonly updatedAtUtcMs: number | null;
  /** When the response was received by the extension. Never used as the publication time. */
  readonly receivedAtUtcMs: number;
}

export type Freshness = "FRESH" | "AGING" | "STALE" | "UNKNOWN" | "FUTURE";
