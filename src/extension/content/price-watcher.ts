/**
 * Watches the calibrated mazaneh price element with a MutationObserver (spec §5.1, §16).
 * - Mutations are coalesced by a throttle (default ≥250 ms between reads): no heavy work per mutation.
 * - Only real value changes become samples (ChangeDeduper); repeats are not new data.
 * - A dash/invalid value is reported immediately as a halt condition and resets the deduper.
 * - Mutations inside the extension host are ignored.
 * Read-only: never clicks, never writes to the page.
 */
import { ChangeDeduper, Throttle, realScheduler, type Scheduler } from "../../core/market-data/dedupe";
import type { FieldRead, MazanehSample } from "../../core/market-data/types";
import { isExtensionOwned, readField } from "./page-reader";

export interface PriceWatcherCallbacks {
  /** Every throttled read, valid or not (drives status/halt). */
  onRead(read: FieldRead, atUtcMs: number): void;
  /** Only real changes of a valid price. */
  onSample(sample: MazanehSample): void;
}

export class PriceWatcher {
  private observer: MutationObserver | null = null;
  private readonly throttle: Throttle;
  readonly dedupe = new ChangeDeduper<number>();
  lastValidAtUtcMs: number | null = null;

  constructor(
    private readonly doc: Document,
    private readonly getSelector: () => string | undefined,
    private readonly cb: PriceWatcherCallbacks,
    private readonly sched: Scheduler = realScheduler,
    minIntervalMs = 250,
  ) {
    this.throttle = new Throttle(() => this.readNow(), minIntervalMs, sched);
  }

  start(): void {
    if (this.observer) return;
    const MO = this.doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
    this.observer = new MO((records) => {
      for (const r of records) {
        const target = r.target.nodeType === 1 ? (r.target as Element) : r.target.parentElement;
        if (target && isExtensionOwned(target)) continue;
        this.throttle.trigger();
        return;
      }
    });
    this.observer.observe(this.doc.documentElement, { subtree: true, childList: true, characterData: true, attributes: false });
    this.throttle.trigger();
  }

  stop(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.throttle.cancel();
  }

  get running(): boolean {
    return this.observer !== null;
  }

  /** Also used by a slow heartbeat so silence (no mutations) is still detected. */
  readNow(): FieldRead {
    const selector = this.getSelector();
    const read = readField(this.doc, selector);
    const at = this.sched.now();
    if (read.status === "OK" && read.value !== null && selector) {
      this.lastValidAtUtcMs = at;
      const seq = this.dedupe.offer(read.value);
      if (seq !== null) this.cb.onSample({ tsUtcMs: at, price: read.value, kind: "DISPLAYED_INDICATIVE", selector, seq });
    } else {
      this.dedupe.reset();
    }
    this.cb.onRead(read, at);
    return read;
  }
}
