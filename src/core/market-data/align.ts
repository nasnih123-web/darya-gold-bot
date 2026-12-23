/**
 * Time-series preparation and alignment of XAU(t) and Darya(t) (spec §5.1–§5.3).
 *
 * Rules enforced here (pure, no DOM, no clock):
 *  - Every point carries a validity time in UTC epoch ms.
 *    · XAU: the provider publication time `updatedAt` — never the receive time.
 *    · Darya: the time the change was observed in the page.
 *  - Duplicates are removed: XAU by (updatedAt, price); Darya by consecutive equal prices.
 *  - Quotes without a valid publication time are excluded and COUNTED (missing timestamp),
 *    never re-labelled with the receive time.
 *  - Alignment is "as-of": the value of a series at time t is the last point with time ≤ t.
 *    A point published after t is never visible at t (no look-ahead). For XAU the point must
 *    also have been RECEIVED by t, since a decision at t could not have known it earlier.
 *  - Clock skew, uneven cadence, gaps, network delay and abnormal times are detected and reported.
 */
import type { MazanehSample, OunceQuote } from "./types";

export interface SeriesPoint {
  /** Validity time (UTC ms). */
  readonly t: number;
  /** When the value became known to the extension (UTC ms). t ≤ known for a sane clock. */
  readonly known: number;
  readonly v: number;
}

export interface CadenceStats {
  readonly n: number; // number of intervals
  readonly minMs: number | null;
  readonly p10Ms: number | null;
  readonly medianMs: number | null;
  readonly p90Ms: number | null;
  readonly maxMs: number | null;
}

export interface Gap {
  readonly fromT: number;
  readonly toT: number;
  readonly durationMs: number;
}

export interface OunceSeriesReport {
  readonly series: SeriesPoint[];
  readonly inputCount: number;
  readonly duplicateCount: number;
  readonly missingTimestampCount: number;
  /** Publication time later than receive time beyond tolerance: provider or local clock wrong. */
  readonly futureTimestampCount: number;
  /** Publication times going backwards relative to the previous accepted quote. */
  readonly nonMonotonicCount: number;
  /** Accepted points whose price equals the previous accepted price (new updatedAt, same price). */
  readonly unchangedPriceCount: number;
  /** Receive − publication delay (provider + network + polling), ms. */
  readonly delay: CadenceStats;
  /** Publication cadence (interval between consecutive accepted updatedAt). */
  readonly cadence: CadenceStats;
  /** Cadence restricted to points where the price actually changed. */
  readonly changeCadence: CadenceStats;
  readonly gaps: Gap[];
  /**
   * Lower bound for the local clock error vs the provider clock (ms). Positive = local clock is
   * BEHIND the provider by at least this much (we received a quote "before" it was published).
   * null if never observed.
   */
  readonly localClockBehindAtLeastMs: number | null;
}

export interface DaryaSeriesReport {
  readonly series: SeriesPoint[];
  readonly inputCount: number;
  readonly duplicateCount: number;
  /** Sequence numbers skipped within one page session (a sample was lost before storage). */
  readonly missingBySeqCount: number;
  readonly nonMonotonicCount: number;
  readonly invalidCount: number;
  readonly cadence: CadenceStats;
  readonly gaps: Gap[];
}

export const DEFAULT_ALIGN_CONFIG = {
  /** Tolerated "published after received" before a quote is flagged as a future/skew error. */
  futureToleranceMs: 5_000,
  /** A gap is an interval larger than gapFactor × median cadence and ≥ minGapMs. */
  gapFactor: 4,
  minGapMs: 120_000,
} as const;
export type AlignConfig = typeof DEFAULT_ALIGN_CONFIG;

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (pos - lo);
}

export function stats(values: readonly number[]): CadenceStats {
  const s = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  return {
    n: s.length,
    minMs: s.length ? (s[0] as number) : null,
    p10Ms: quantile(s, 0.1),
    medianMs: quantile(s, 0.5),
    p90Ms: quantile(s, 0.9),
    maxMs: s.length ? (s[s.length - 1] as number) : null,
  };
}

export function intervals(times: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < times.length; i++) out.push((times[i] as number) - (times[i - 1] as number));
  return out;
}

export function detectGaps(times: readonly number[], cfg: Pick<AlignConfig, "gapFactor" | "minGapMs"> = DEFAULT_ALIGN_CONFIG): Gap[] {
  const iv = intervals(times);
  const med = stats(iv).medianMs;
  if (med === null) return [];
  const limit = Math.max(cfg.minGapMs, med * cfg.gapFactor);
  const gaps: Gap[] = [];
  for (let i = 0; i < iv.length; i++) {
    const d = iv[i] as number;
    if (d > limit) gaps.push({ fromT: times[i] as number, toT: times[i + 1] as number, durationMs: d });
  }
  return gaps;
}

/** Builds the XAU series from stored quotes (any order, may contain repeats). */
export function buildOunceSeries(quotes: readonly OunceQuote[], cfg: AlignConfig = DEFAULT_ALIGN_CONFIG): OunceSeriesReport {
  let missingTs = 0;
  let future = 0;
  let behind: number | null = null;
  const valid: OunceQuote[] = [];
  for (const q of quotes) {
    if (q.updatedAtUtcMs === null || !Number.isFinite(q.updatedAtUtcMs) || !Number.isFinite(q.price) || q.price <= 0) {
      missingTs += 1;
      continue;
    }
    const lead = q.updatedAtUtcMs - q.receivedAtUtcMs; // >0: published "after" received
    if (lead > 0) behind = Math.max(behind ?? 0, lead);
    if (lead > cfg.futureToleranceMs) {
      future += 1;
      continue; // a timestamp from the future cannot be trusted for alignment
    }
    valid.push(q);
  }
  // Order by receive time to detect publication times going backwards as they arrived.
  valid.sort((a, b) => a.receivedAtUtcMs - b.receivedAtUtcMs);
  const seen = new Set<string>();
  let dup = 0;
  let nonMono = 0;
  let lastPub = Number.NEGATIVE_INFINITY;
  const accepted: OunceQuote[] = [];
  for (const q of valid) {
    const key = `${q.updatedAtUtcMs}|${q.price}`;
    if (seen.has(key)) {
      dup += 1;
      continue;
    }
    seen.add(key);
    const pub = q.updatedAtUtcMs as number;
    if (pub <= lastPub) {
      nonMono += 1;
      continue; // an older publication arriving later is not a new observation
    }
    lastPub = pub;
    accepted.push(q);
  }
  let unchanged = 0;
  const series: SeriesPoint[] = [];
  const changeTimes: number[] = [];
  for (const q of accepted) {
    const prev = series[series.length - 1];
    if (prev && prev.v === q.price) unchanged += 1;
    else changeTimes.push(q.updatedAtUtcMs as number);
    series.push({ t: q.updatedAtUtcMs as number, known: Math.max(q.receivedAtUtcMs, q.updatedAtUtcMs as number), v: q.price });
  }
  const pubTimes = series.map((p) => p.t);
  return {
    series,
    inputCount: quotes.length,
    duplicateCount: dup,
    missingTimestampCount: missingTs,
    futureTimestampCount: future,
    nonMonotonicCount: nonMono,
    unchangedPriceCount: unchanged,
    delay: stats(accepted.map((q) => q.receivedAtUtcMs - (q.updatedAtUtcMs as number))),
    cadence: stats(intervals(pubTimes)),
    changeCadence: stats(intervals(changeTimes)),
    gaps: detectGaps(pubTimes, cfg),
    localClockBehindAtLeastMs: behind,
  };
}

/** Builds the Darya series from stored change samples (any order). */
export function buildDaryaSeries(samples: readonly MazanehSample[], cfg: AlignConfig = DEFAULT_ALIGN_CONFIG): DaryaSeriesReport {
  let invalid = 0;
  const ok = samples.filter((s) => {
    const good = Number.isFinite(s.tsUtcMs) && Number.isFinite(s.price) && s.price > 0;
    if (!good) invalid += 1;
    return good;
  });
  // Detect missing by sequence BEFORE sorting by time (seq is per page session; a drop to a
  // lower seq means a new session, not a loss).
  let missing = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = (samples[i - 1] as MazanehSample).seq;
    const b = (samples[i] as MazanehSample).seq;
    if (b > a + 1) missing += b - a - 1;
  }
  let nonMono = 0;
  for (let i = 1; i < ok.length; i++) if ((ok[i] as MazanehSample).tsUtcMs < (ok[i - 1] as MazanehSample).tsUtcMs) nonMono += 1;
  const sorted = [...ok].sort((a, b) => a.tsUtcMs - b.tsUtcMs || a.seq - b.seq);
  let dup = 0;
  const series: SeriesPoint[] = [];
  for (const s of sorted) {
    const prev = series[series.length - 1];
    if (prev && prev.v === s.price) {
      dup += 1;
      continue;
    }
    if (prev && prev.t === s.tsUtcMs) {
      // Two values in the same millisecond: the later one (higher seq) is the visible state.
      series[series.length - 1] = { t: s.tsUtcMs, known: s.tsUtcMs, v: s.price };
      dup += 1;
      continue;
    }
    series.push({ t: s.tsUtcMs, known: s.tsUtcMs, v: s.price });
  }
  const times = series.map((p) => p.t);
  return {
    series,
    inputCount: samples.length,
    duplicateCount: dup,
    missingBySeqCount: missing,
    nonMonotonicCount: nonMono,
    invalidCount: invalid,
    cadence: stats(intervals(times)),
    gaps: detectGaps(times, cfg),
  };
}

/**
 * As-of lookup without look-ahead: the last point with validity time ≤ t AND known ≤ t.
 * Series must be sorted by t. Returns the index, or -1.
 */
export function asOfIndex(series: readonly SeriesPoint[], t: number): number {
  let lo = 0;
  let hi = series.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((series[mid] as SeriesPoint).t <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  // Step back over points not yet received at t (publication ≤ t but delivery > t).
  while (ans >= 0 && (series[ans] as SeriesPoint).known > t) ans -= 1;
  return ans;
}

export interface AlignedRow {
  readonly t: number;
  readonly xau: number | null;
  readonly xauAgeMs: number | null;
  readonly darya: number | null;
  readonly daryaAgeMs: number | null;
  /** true when both values exist and are younger than their max age. */
  readonly usable: boolean;
}

export interface AlignOptions {
  readonly stepMs: number;
  readonly startT?: number;
  readonly endT?: number;
  readonly xauMaxAgeMs: number;
  readonly daryaMaxAgeMs: number;
}

/** Aligns both series on a regular grid using as-of lookups (no interpolation, no future data). */
export function alignAsOf(xau: readonly SeriesPoint[], darya: readonly SeriesPoint[], o: AlignOptions): AlignedRow[] {
  if (!(o.stepMs > 0)) throw new RangeError("stepMs must be > 0");
  const first = Math.max(xau[0]?.t ?? Number.POSITIVE_INFINITY, darya[0]?.t ?? Number.POSITIVE_INFINITY);
  const last = Math.min(xau[xau.length - 1]?.known ?? Number.NEGATIVE_INFINITY, darya[darya.length - 1]?.t ?? Number.NEGATIVE_INFINITY);
  const start = o.startT ?? first;
  const end = o.endT ?? last;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
  const rows: AlignedRow[] = [];
  const maxRows = 200_000;
  for (let t = start; t <= end && rows.length < maxRows; t += o.stepMs) {
    const xi = asOfIndex(xau, t);
    const di = asOfIndex(darya, t);
    const x = xi >= 0 ? (xau[xi] as SeriesPoint) : null;
    const d = di >= 0 ? (darya[di] as SeriesPoint) : null;
    const xAge = x ? t - x.t : null;
    const dAge = d ? t - d.t : null;
    rows.push({
      t,
      xau: x?.v ?? null,
      xauAgeMs: xAge,
      darya: d?.v ?? null,
      daryaAgeMs: dAge,
      usable: x !== null && d !== null && (xAge as number) <= o.xauMaxAgeMs && (dAge as number) <= o.daryaMaxAgeMs,
    });
  }
  return rows;
}

export interface DataQualityReport {
  readonly ounce: Omit<OunceSeriesReport, "series">;
  readonly darya: Omit<DaryaSeriesReport, "series">;
  readonly overlapStartT: number | null;
  readonly overlapEndT: number | null;
  readonly warnings: string[];
}

/** Summarises both series and lists human-readable (Persian) warnings. */
export function qualityReport(o: OunceSeriesReport, d: DaryaSeriesReport): DataQualityReport {
  const { series: os, ...ounce } = o;
  const { series: ds, ...darya } = d;
  const w: string[] = [];
  if (ounce.missingTimestampCount > 0) w.push(`${ounce.missingTimestampCount} قیمت اونس بدون زمان انتشار معتبر کنار گذاشته شد.`);
  if (ounce.futureTimestampCount > 0) w.push(`${ounce.futureTimestampCount} قیمت اونس زمان انتشار در آینده داشت (خطای ساعت منبع یا سیستم).`);
  if (ounce.localClockBehindAtLeastMs !== null && ounce.localClockBehindAtLeastMs > 1000)
    w.push(`ساعت سیستم دست‌کم ${Math.round(ounce.localClockBehindAtLeastMs / 1000)} ثانیه از ساعت منبع اونس عقب است.`);
  if (ounce.nonMonotonicCount > 0) w.push(`${ounce.nonMonotonicCount} قیمت اونس با زمان انتشار قدیمی‌تر دیر رسید.`);
  if (darya.missingBySeqCount > 0) w.push(`${darya.missingBySeqCount} تغییر مظنه پیش از ذخیره گم شده است.`);
  if (ounce.gaps.length) w.push(`${ounce.gaps.length} وقفهٔ بلند در سری اونس.`);
  if (darya.gaps.length) w.push(`${darya.gaps.length} وقفهٔ بلند در سری مظنه.`);
  const med = ounce.cadence.medianMs;
  if (med !== null && med >= 10_000) w.push(`فاصلهٔ میانهٔ انتشار اونس ${Math.round(med / 1000)} ثانیه است؛ تأخیرهای کوتاه‌تر از این قابل‌تفکیک نیستند.`);
  const oStart = os[0]?.t ?? null;
  const dStart = ds[0]?.t ?? null;
  const oEnd = os[os.length - 1]?.t ?? null;
  const dEnd = ds[ds.length - 1]?.t ?? null;
  const s = oStart !== null && dStart !== null ? Math.max(oStart, dStart) : null;
  const e = oEnd !== null && dEnd !== null ? Math.min(oEnd, dEnd) : null;
  const overlap = s !== null && e !== null && e > s;
  if (!overlap) w.push("دو سری هم‌پوشانی زمانی ندارند.");
  return { ounce, darya, overlapStartT: overlap ? s : null, overlapEndT: overlap ? e : null, warnings: w };
}
