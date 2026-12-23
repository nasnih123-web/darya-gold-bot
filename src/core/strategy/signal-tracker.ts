/**
 * Event-driven signal lifecycle (1.1 remediation spec §7). Pure; time and ids are injected.
 *
 * Replaces the 1.0 path where the live analysis was cached for 60 s in the service worker and
 * refreshed every 30 s in the page, so `currentSignal()` / `freshEntryGate()` could act on a decision
 * up to ~90 s old. Now:
 *
 *  1. every EFFECTIVE input change (new XAU publication, new mazaneh price, new FX rate) marks the
 *     active signal as needing re-evaluation; until a decision computed from inputs at least that new
 *     arrives, `current()` returns null (no stale signal can authorise anything);
 *  2. an XAU move against the signal direction cancels it at once (XAU_REVERSED);
 *  3. an FX change cancels it (FX_CHANGED) — the fair value must be recomputed;
 *  4. expiry, a non-FRESH ounce, stale mazaneh or stale/invalid FX cancel it;
 *  5. a decision is accepted only if its inputs match the newest inputs the tracker has seen
 *     (`INPUTS_OUTDATED` otherwise) — a slow evaluation can never resurrect an old picture;
 *  6. every signal has a unique id, the model version, the exact inputs and an expiry;
 *  7. the executor path must call `freshForAction()`, which only returns a signal whose decision was
 *     computed at or after the given instant (the re-computation done right before the click).
 */
import type { Direction } from "./signal";
import type { Freshness } from "../market-data/types";

export const SIGNAL_MODEL_VERSION = "latency-fv-signal/1.1.0-dev";

export interface SignalInputRefs {
  /** XAU publication time (provider timestamp) and price the decision used. */
  readonly xauPublishedAtUtcMs: number | null;
  readonly xauPrice: number | null;
  readonly xauSourceId: string | null;
  /** Observation time (MutationObserver) and price of the mazaneh the decision used. */
  readonly daryaObservedAtUtcMs: number | null;
  readonly daryaPrice: number | null;
  /** FX publication time / rate / type the decision used; null = no FX (no-FX model). */
  readonly fxPublishedAtUtcMs: number | null;
  readonly fxRate: number | null;
  readonly fxRateType: string | null;
  readonly lagCalibratedAtUtcMs: number | null;
}

export interface DecisionInput {
  readonly computedAtUtcMs: number;
  readonly direction: Direction | null;
  readonly expectedNetLines: number | null;
  readonly expiresAtUtcMs: number | null;
  readonly autoTradeEligible: boolean;
  readonly executionLatencyMs: number | null;
  readonly remainingOpportunityWindowMs: number | null;
  readonly rejectionsFa: readonly string[];
  readonly inputs: SignalInputRefs;
}

export interface TrackedSignal {
  readonly id: string;
  readonly modelVersion: string;
  readonly createdAtUtcMs: number;
  readonly decisionComputedAtUtcMs: number;
  /** Page clock when this decision was applied (used by freshForAction). */
  readonly appliedAtUtcMs: number;
  readonly expiresAtUtcMs: number;
  readonly direction: Direction;
  readonly expectedNetLines: number;
  readonly autoTradeEligible: boolean;
  readonly executionLatencyMs: number | null;
  readonly remainingOpportunityWindowMs: number | null;
  readonly inputs: SignalInputRefs;
}

export type CancelReason = "EXPIRED" | "XAU_REVERSED" | "XAU_NOT_FRESH" | "DARYA_STALE" | "FX_CHANGED" | "FX_INVALID" | "INPUTS_CHANGED" | "NO_SIGNAL_IN_NEW_DECISION";

export const CANCEL_FA: Readonly<Record<CancelReason, string>> = {
  EXPIRED: "سیگنال منقضی شد",
  XAU_REVERSED: "جهت اونس برگشت؛ سیگنال قبلی باطل شد",
  XAU_NOT_FRESH: "دادهٔ اونس تازه نیست؛ سیگنال لغو شد",
  DARYA_STALE: "قیمت مظنه کهنه است؛ سیگنال لغو شد",
  FX_CHANGED: "نرخ ارز تغییر کرد؛ ارزش منصفانه باید دوباره محاسبه شود",
  FX_INVALID: "نرخ ارز نامعتبر یا کهنه است؛ سیگنال لغو شد",
  INPUTS_CHANGED: "دادهٔ جدید رسید؛ سیگنال تا ارزیابی دوباره معتبر نیست",
  NO_SIGNAL_IN_NEW_DECISION: "ارزیابی تازه سیگنالی تأیید نکرد",
};

export type ApplyOutcome = "ACCEPTED" | "NO_SIGNAL" | "INPUTS_OUTDATED";

export interface TrackerConfig {
  /** Mazaneh silence after which a signal is cancelled (DARYA_STALE). */
  readonly daryaStaleMs: number;
  /** XAU move against the direction that counts as a reversal (USD). 0 = any move against. */
  readonly reversalUsd: number;
}

export const DEFAULT_TRACKER_CONFIG: TrackerConfig = { daryaStaleMs: 10 * 60_000, reversalUsd: 0 };

export interface TrackerState {
  readonly active: TrackedSignal | null;
  readonly dirty: boolean;
  readonly lastCancel: { readonly reason: CancelReason; readonly atUtcMs: number; readonly signalId: string | null } | null;
}

let seq = 0;
/** Unique id: model version + creation time + process counter + random suffix (no collisions within a page session). */
export function newSignalId(nowUtcMs: number, rnd: () => number = Math.random): string {
  seq = (seq + 1) % 1_000_000;
  return `sig-${nowUtcMs}-${seq}-${Math.floor(rnd() * 0xffffffff).toString(16).padStart(8, "0")}`;
}

export class SignalTracker {
  private active: TrackedSignal | null = null;
  private dirty = true;
  private lastCancel: TrackerState["lastCancel"] = null;
  /** Newest inputs seen (a decision must be computed from these to be accepted). */
  private latest: { xauPub: number | null; xauPrice: number | null; daryaAt: number | null; fxPub: number | null } = { xauPub: null, xauPrice: null, daryaAt: null, fxPub: null };

  constructor(
    private readonly cfg: TrackerConfig = DEFAULT_TRACKER_CONFIG,
    private readonly idGen: (now: number) => string = (n) => newSignalId(n),
  ) {}

  state(): TrackerState {
    return { active: this.active, dirty: this.dirty, lastCancel: this.lastCancel };
  }

  private cancel(reason: CancelReason, now: number): void {
    this.lastCancel = { reason, atUtcMs: now, signalId: this.active?.id ?? null };
    this.active = null;
  }

  /** New XAU publication (provider timestamp). A move against the signal cancels it immediately. */
  onXau(price: number, publishedAtUtcMs: number | null, now: number): void {
    const changed = publishedAtUtcMs !== this.latest.xauPub || price !== this.latest.xauPrice;
    if (!changed) return;
    const s = this.active;
    if (s && s.inputs.xauPrice !== null) {
      const dir = s.direction === "BUY" ? 1 : -1;
      if ((price - s.inputs.xauPrice) * dir < -this.cfg.reversalUsd) this.cancel("XAU_REVERSED", now);
    }
    this.latest = { ...this.latest, xauPub: publishedAtUtcMs, xauPrice: price };
    this.dirty = true;
  }

  /** New effective mazaneh price (observation time). Residual must be re-evaluated. */
  onDarya(observedAtUtcMs: number): void {
    if (observedAtUtcMs === this.latest.daryaAt) return;
    this.latest = { ...this.latest, daryaAt: observedAtUtcMs };
    this.dirty = true;
  }

  /** New FX publication. The fair value must be recomputed; the active signal is void. */
  onFx(publishedAtUtcMs: number | null, now: number): void {
    if (publishedAtUtcMs === this.latest.fxPub) return;
    if (this.active) this.cancel("FX_CHANGED", now);
    this.latest = { ...this.latest, fxPub: publishedAtUtcMs };
    this.dirty = true;
  }

  /** Applies a decision computed by the analysis. Accepted only when built from the newest inputs. */
  apply(d: DecisionInput, now: number): ApplyOutcome {
    const L = this.latest;
    const outdated =
      (L.xauPub !== null && d.inputs.xauPublishedAtUtcMs !== null && d.inputs.xauPublishedAtUtcMs < L.xauPub) ||
      (L.xauPub !== null && d.inputs.xauPublishedAtUtcMs === null) ||
      (L.daryaAt !== null && (d.inputs.daryaObservedAtUtcMs === null || d.inputs.daryaObservedAtUtcMs < L.daryaAt)) ||
      (L.fxPub !== null && (d.inputs.fxPublishedAtUtcMs === null || d.inputs.fxPublishedAtUtcMs < L.fxPub));
    if (outdated) {
      if (this.active) this.cancel("INPUTS_CHANGED", now);
      this.dirty = true;
      return "INPUTS_OUTDATED";
    }
    this.dirty = false;
    if (!d.direction || d.expectedNetLines === null || d.expiresAtUtcMs === null || d.expiresAtUtcMs <= now) {
      if (this.active) this.cancel("NO_SIGNAL_IN_NEW_DECISION", now);
      return "NO_SIGNAL";
    }
    // Same direction and same inputs ⇒ keep the id (no churn); otherwise a NEW signal with a new id.
    const prev = this.active;
    const same =
      prev &&
      prev.direction === d.direction &&
      prev.inputs.xauPublishedAtUtcMs === d.inputs.xauPublishedAtUtcMs &&
      prev.inputs.daryaObservedAtUtcMs === d.inputs.daryaObservedAtUtcMs &&
      prev.inputs.fxPublishedAtUtcMs === d.inputs.fxPublishedAtUtcMs;
    this.active = {
      id: same ? prev.id : this.idGen(now),
      modelVersion: SIGNAL_MODEL_VERSION,
      createdAtUtcMs: same ? prev.createdAtUtcMs : now,
      decisionComputedAtUtcMs: d.computedAtUtcMs,
      appliedAtUtcMs: now,
      expiresAtUtcMs: d.expiresAtUtcMs,
      direction: d.direction,
      expectedNetLines: d.expectedNetLines,
      autoTradeEligible: d.autoTradeEligible === true,
      executionLatencyMs: d.executionLatencyMs,
      remainingOpportunityWindowMs: d.remainingOpportunityWindowMs,
      inputs: d.inputs,
    };
    return "ACCEPTED";
  }

  /**
   * The signal usable NOW, or null. Cancels on expiry, non-FRESH ounce, stale mazaneh, invalid FX
   * (when the signal used FX). A dirty tracker (new input since the last decision) returns null.
   */
  current(now: number, env: { ounceFreshness: Freshness; daryaLastChangeAtUtcMs: number | null; fxValid: boolean | null }): TrackedSignal | null {
    const s = this.active;
    if (!s) return null;
    if (now >= s.expiresAtUtcMs) {
      this.cancel("EXPIRED", now);
      return null;
    }
    if (env.ounceFreshness !== "FRESH") {
      this.cancel("XAU_NOT_FRESH", now);
      return null;
    }
    if (env.daryaLastChangeAtUtcMs === null || now - env.daryaLastChangeAtUtcMs > this.cfg.daryaStaleMs) {
      this.cancel("DARYA_STALE", now);
      return null;
    }
    if (s.inputs.fxPublishedAtUtcMs !== null && env.fxValid !== true) {
      this.cancel("FX_INVALID", now);
      return null;
    }
    if (this.dirty) return null;
    return s;
  }

  /** Executor path: only a signal whose decision was (re)applied at/after `recomputedSinceUtcMs` (page clock). */
  freshForAction(now: number, recomputedSinceUtcMs: number, env: Parameters<SignalTracker["current"]>[1]): TrackedSignal | null {
    const s = this.current(now, env);
    return s && s.appliedAtUtcMs >= recomputedSinceUtcMs ? s : null;
  }
}
