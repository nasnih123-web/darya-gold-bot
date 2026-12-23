/**
 * Records a value only when it actually changes (spec §5.1: unchanged repeats are not new data).
 * Pure: time is passed in.
 */
export class ChangeDeduper<T> {
  private last: T | undefined;
  private hasLast = false;
  private seq = 0;

  constructor(private readonly equals: (a: T, b: T) => boolean = Object.is) {}

  /** Returns the new sequence number when `value` differs from the last accepted value, else null. */
  offer(value: T): number | null {
    if (this.hasLast && this.equals(this.last as T, value)) return null;
    this.last = value;
    this.hasLast = true;
    this.seq += 1;
    return this.seq;
  }

  /** Restores the last accepted value (e.g. after a reload) so the first read is not double-counted. */
  restore(value: T, seq: number): void {
    this.last = value;
    this.hasLast = true;
    this.seq = seq;
  }

  /** Invalidates the last value, e.g. after a dash: the next valid value counts as a change. */
  reset(): void {
    this.hasLast = false;
    this.last = undefined;
  }

  get lastSeq(): number {
    return this.seq;
  }
}

/**
 * Coalescing throttle: many triggers within `minIntervalMs` cause at most one run, at the
 * trailing edge. The scheduler is injected so tests can drive time.
 */
export interface Scheduler {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realScheduler: Scheduler = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class Throttle {
  private lastRun = Number.NEGATIVE_INFINITY;
  private pending: unknown = null;
  runs = 0;

  constructor(
    private readonly fn: () => void,
    private readonly minIntervalMs: number,
    private readonly sched: Scheduler = realScheduler,
  ) {}

  trigger(): void {
    if (this.pending !== null) return; // already scheduled: coalesce
    const wait = Math.max(0, this.lastRun + this.minIntervalMs - this.sched.now());
    this.pending = this.sched.setTimeout(() => {
      this.pending = null;
      this.lastRun = this.sched.now();
      this.runs += 1;
      this.fn();
    }, wait);
  }

  cancel(): void {
    if (this.pending !== null) this.sched.clearTimeout(this.pending);
    this.pending = null;
  }
}
