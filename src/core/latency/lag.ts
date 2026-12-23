/**
 * Lag estimation between XAU(t) and Darya(t) (spec §5.4). Pure and deterministic.
 *
 * Never uses price LEVELS for the lag conclusion. Methods:
 *  1. Cross-correlation of grid increments (returns) for lags in [-maxLag, +maxLag], at several
 *     grid steps (multi-window).
 *  2. Event study: for every XAU change event, the Darya move over horizons H; β(H) is the
 *     regression slope of ΔDarya_H on ΔXAU. The lag is the half-reaction time: the first H at
 *     which β(H) reaches 50 % of its plateau.
 *  3. Change-point co-occurrence: for every Darya change, the delay since the previous XAU change,
 *     direction-consistent pairs versus a circular-shift baseline.
 *  4. Rolling lag over consecutive windows → stability.
 *  5. Out-of-sample check: β and lag fitted on the first part, prediction quality on the rest.
 *  6. Uncertainty: deterministic bootstrap over XAU events → percentile interval.
 *
 * Statistical power: only XAU points whose PRICE CHANGED are events. Repeated/stale ounce
 * publications (same price, new updatedAt) are excluded, so a flat 30 s feed cannot inflate N.
 * The effective sample size used for significance is the number of XAU change events, never the
 * number of grid points.
 *
 * Resolution: XAU is only observed every ~30 s, so its true move time is uncertain by up to one
 * publication interval C. `resolutionLimit` reports the implied floor (SD ≈ C/√12) and every
 * estimate whose interval reaches below C is flagged RESOLUTION_LIMITED.
 */
import { asOfIndex, stats, intervals, type SeriesPoint } from "../market-data/align";

export type LagConfidence = "OK" | "INSUFFICIENT_DATA" | "NOT_SIGNIFICANT" | "UNSTABLE" | "OOS_FAILED" | "UNCERTAIN";
export type LagFlag = "RESOLUTION_LIMITED" | "DARYA_LEADS_PUBLICATION" | "FEW_DARYA_CHANGES" | "NOT_ACTIONABLE_AFTER_DELIVERY";

export interface LagConfig {
  readonly maxLagMs: number;
  readonly gridStepsMs: readonly number[];
  readonly horizonsMs: readonly number[];
  readonly minEvents: number;
  readonly bootstrapIterations: number;
  readonly rollingWindowMs: number;
  readonly oosFraction: number;
  /** Max acceptable width of the uncertainty interval (ms) for state OK. */
  readonly maxIntervalWidthMs: number;
  /** Max acceptable IQR of rolling lags (ms) for state OK. */
  readonly maxRollingIqrMs: number;
  readonly seed: number;
}

export const DEFAULT_LAG_CONFIG: LagConfig = {
  maxLagMs: 180_000,
  gridStepsMs: [1_000, 5_000, 15_000, 30_000],
  // 5 s horizon grid: a coarse grid biases the interpolated half-reaction time.
  horizonsMs: Array.from({ length: 37 }, (_, i) => i * 5_000),
  minEvents: 30,
  bootstrapIterations: 200,
  rollingWindowMs: 2 * 3600_000,
  oosFraction: 0.3,
  maxIntervalWidthMs: 60_000,
  maxRollingIqrMs: 45_000,
  seed: 12345,
};

export interface XauEvent {
  readonly t: number; // publication time
  readonly known: number; // receive time
  readonly dx: number; // change vs previous published price
}

export interface CrossCorrResult {
  readonly stepMs: number;
  readonly bestLagMs: number | null;
  readonly bestCorr: number | null;
  /** 2/√N_eff significance threshold, N_eff = XAU change events in range. */
  readonly threshold: number | null;
  readonly corrByLag: readonly { lagMs: number; corr: number }[];
}

export interface EventStudyResult {
  readonly betaByHorizon: readonly { horizonMs: number; beta: number | null; r2: number | null; n: number }[];
  readonly plateauBeta: number | null;
  readonly halfReactionMs: number | null;
}

export interface CoOccurrenceResult {
  readonly pairs: number;
  readonly consistentPairs: number;
  readonly medianDelayMs: number | null;
  /** consistent-pair rate minus circular-shift baseline rate (excess co-occurrence). */
  readonly excessRate: number | null;
}

export interface OosResult {
  readonly trainEvents: number;
  readonly testEvents: number;
  readonly betaTrain: number | null;
  /** Out-of-sample R² of ΔDarya_H ≈ β·ΔXAU on the test events (can be negative). */
  readonly r2Test: number | null;
  readonly r2Train: number | null;
  /** Fraction of test events where sign(predicted) = sign(actual), among non-zero actual moves. */
  readonly directionHitRate: number | null;
  readonly rmseLines: number | null;
  readonly passed: boolean;
}

export interface ResolutionLimit {
  readonly publicationCadenceMedianMs: number | null;
  readonly changeCadenceMedianMs: number | null;
  /** SD of the unknown true move time within one publication interval: C/√12. */
  readonly quantizationSdMs: number | null;
  /** Lags shorter than this cannot be distinguished from zero with this feed. */
  readonly minResolvableLagMs: number | null;
  readonly deliveryDelayMedianMs: number | null;
}

export interface LagEstimate {
  /**
   * Half-reaction time measured from the XAU PUBLICATION time (the actionable quantity: what a
   * trader could know). Because a ~C-second feed reports moves that accumulated over the previous
   * interval, this is ≈ (true lag vs the underlying move) − C/2.
   */
  readonly lagMs: number | null;
  /** lagMs + C/2: rough lag vs the (unobserved) underlying move; uncertain by ≈ C/√12. */
  readonly impliedLagVsMoveMs: number | null;
  readonly intervalMs: readonly [number, number] | null;
  readonly validEvents: number;
  readonly daryaChanges: number;
  readonly fitQuality: { readonly r2AtLag: number | null; readonly peakCorr: number | null; readonly corrThreshold: number | null };
  readonly stability: { readonly rollingLagsMs: readonly number[]; readonly iqrMs: number | null; readonly blocksAgree: boolean | null };
  readonly crossCorr: readonly CrossCorrResult[];
  readonly eventStudy: EventStudyResult;
  readonly coOccurrence: CoOccurrenceResult;
  readonly oos: OosResult;
  readonly resolution: ResolutionLimit;
  readonly calibratedAtUtcMs: number;
  readonly confidence: LagConfidence;
  readonly flags: readonly LagFlag[];
  readonly reasonsFa: readonly string[];
}

/** XAU change events (price changed vs previous publication). Unchanged publications are dropped. */
export function xauEvents(xau: readonly SeriesPoint[]): XauEvent[] {
  const out: XauEvent[] = [];
  for (let i = 1; i < xau.length; i++) {
    const a = xau[i - 1] as SeriesPoint;
    const b = xau[i] as SeriesPoint;
    const dx = b.v - a.v;
    if (dx !== 0 && Number.isFinite(dx)) out.push({ t: b.t, known: b.known, dx });
  }
  return out;
}

/** Value of a series at time t using validity time only (for lag measurement, not trading). */
function valueAt(series: readonly SeriesPoint[], t: number): number | null {
  // Lag MEASUREMENT uses the publication time; trading decisions use asOfIndex (known ≤ t).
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
  return ans >= 0 ? (series[ans] as SeriesPoint).v : null;
}

function pearson(a: readonly number[], b: readonly number[]): number | null {
  const n = Math.min(a.length, b.length);
  if (n < 3) return null;
  let sa = 0;
  let sb = 0;
  for (let i = 0; i < n; i++) {
    sa += a[i] as number;
    sb += b[i] as number;
  }
  const ma = sa / n;
  const mb = sb / n;
  let cov = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i++) {
    const x = (a[i] as number) - ma;
    const y = (b[i] as number) - mb;
    cov += x * y;
    va += x * x;
    vb += y * y;
  }
  if (va === 0 || vb === 0) return null;
  return cov / Math.sqrt(va * vb);
}

/** Increments of the as-of step function on a regular grid. */
function gridIncrements(series: readonly SeriesPoint[], start: number, end: number, step: number): number[] {
  const out: number[] = [];
  let prev = valueAt(series, start);
  for (let t = start + step; t <= end; t += step) {
    const v = valueAt(series, t);
    out.push(prev !== null && v !== null ? v - prev : 0);
    prev = v;
  }
  return out;
}

export function crossCorrelation(xau: readonly SeriesPoint[], darya: readonly SeriesPoint[], stepMs: number, maxLagMs: number, start: number, end: number): CrossCorrResult {
  const nEvents = xauEvents(xau).filter((e) => e.t >= start && e.t <= end).length;
  const empty: CrossCorrResult = { stepMs, bestLagMs: null, bestCorr: null, threshold: null, corrByLag: [] };
  if (end - start < 4 * stepMs || nEvents < 3) return empty;
  const dx = gridIncrements(xau, start, end, stepMs);
  const dd = gridIncrements(darya, start, end, stepMs);
  const maxK = Math.floor(maxLagMs / stepMs);
  const corrByLag: { lagMs: number; corr: number }[] = [];
  for (let k = -maxK; k <= maxK; k++) {
    const a: number[] = [];
    const b: number[] = [];
    for (let i = 0; i < dx.length; i++) {
      const j = i + k;
      if (j < 0 || j >= dd.length) continue;
      a.push(dx[i] as number);
      b.push(dd[j] as number);
    }
    const c = pearson(a, b);
    if (c !== null) corrByLag.push({ lagMs: k * stepMs, corr: c });
  }
  if (!corrByLag.length) return empty;
  let best = corrByLag[0] as { lagMs: number; corr: number };
  for (const x of corrByLag) if (x.corr > best.corr) best = x;
  return { stepMs, bestLagMs: best.lagMs, bestCorr: best.corr, threshold: 2 / Math.sqrt(nEvents), corrByLag };
}

/** OLS slope through the origin and R² of y ≈ β·x. */
function slope(xs: readonly number[], ys: readonly number[]): { beta: number | null; r2: number | null } {
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i] as number;
    const y = ys[i] as number;
    sxx += x * x;
    sxy += x * y;
    syy += y * y;
  }
  if (sxx === 0 || xs.length < 3) return { beta: null, r2: null };
  const beta = sxy / sxx;
  let sse = 0;
  for (let i = 0; i < xs.length; i++) sse += ((ys[i] as number) - beta * (xs[i] as number)) ** 2;
  return { beta, r2: syy === 0 ? null : 1 - sse / syy };
}

/** Darya move over [t, t+h] measured from the price prevailing just before the XAU event. */
function daryaMove(darya: readonly SeriesPoint[], t: number, h: number): number | null {
  const base = valueAt(darya, t - 1);
  const after = valueAt(darya, t + h);
  return base === null || after === null ? null : after - base;
}

export function eventStudy(events: readonly XauEvent[], darya: readonly SeriesPoint[], horizonsMs: readonly number[], lastDaryaT: number): EventStudyResult {
  const rows = horizonsMs.map((h) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const e of events) {
      if (e.t + h > lastDaryaT) continue;
      const m = daryaMove(darya, e.t, h);
      if (m === null) continue;
      xs.push(e.dx);
      ys.push(m);
    }
    const s = slope(xs, ys);
    return { horizonMs: h, beta: s.beta, r2: s.r2, n: xs.length };
  });
  const valid = rows.filter((r) => r.beta !== null);
  if (!valid.length) return { betaByHorizon: rows, plateauBeta: null, halfReactionMs: null };
  // Plateau: mean β of the longest third of horizons (robust to one noisy horizon).
  const tail = valid.slice(Math.floor((valid.length * 2) / 3));
  const plateau = tail.reduce((s, r) => s + (r.beta as number), 0) / tail.length;
  if (!(plateau > 0)) return { betaByHorizon: rows, plateauBeta: plateau, halfReactionMs: null };
  let half: number | null = null;
  for (let i = 0; i < valid.length; i++) {
    const r = valid[i] as { horizonMs: number; beta: number | null };
    if ((r.beta as number) >= plateau / 2) {
      // Linear interpolation between the previous horizon and this one.
      const p = valid[i - 1];
      if (p && p.beta !== null && (r.beta as number) !== p.beta) {
        const f = (plateau / 2 - p.beta) / ((r.beta as number) - p.beta);
        half = p.horizonMs + f * (r.horizonMs - p.horizonMs);
      } else half = r.horizonMs;
      break;
    }
  }
  return { betaByHorizon: rows, plateauBeta: plateau, halfReactionMs: half };
}

export function coOccurrence(events: readonly XauEvent[], darya: readonly SeriesPoint[], maxLagMs: number): CoOccurrenceResult {
  const changes: { t: number; dd: number }[] = [];
  for (let i = 1; i < darya.length; i++) changes.push({ t: (darya[i] as SeriesPoint).t, dd: (darya[i] as SeriesPoint).v - (darya[i - 1] as SeriesPoint).v });
  if (!events.length || !changes.length) return { pairs: 0, consistentPairs: 0, medianDelayMs: null, excessRate: null };
  const evT = events.map((e) => e.t);
  const measure = (shift: number) => {
    let pairs = 0;
    let consistent = 0;
    const delays: number[] = [];
    for (const c of changes) {
      // last XAU event at or before c.t - shift
      const t = c.t - shift;
      let lo = 0;
      let hi = evT.length - 1;
      let ans = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if ((evT[mid] as number) <= t) {
          ans = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      if (ans < 0) continue;
      const e = events[ans] as XauEvent;
      const delay = t - e.t;
      if (delay > maxLagMs) continue;
      pairs += 1;
      if (Math.sign(e.dx) === Math.sign(c.dd)) {
        consistent += 1;
        delays.push(delay);
      }
    }
    return { pairs, consistent, delays };
  };
  const real = measure(0);
  // Baseline: shift Darya by several large offsets (circular-shift-like) and average the rate.
  const span = (darya[darya.length - 1] as SeriesPoint).t - (darya[0] as SeriesPoint).t;
  const shifts = [0.21, 0.37, 0.53, 0.71].map((f) => Math.round(f * span)).filter((s) => s > 2 * maxLagMs);
  let baseRate: number | null = null;
  if (shifts.length) {
    let r = 0;
    let used = 0;
    for (const s of shifts) {
      const m = measure(s);
      if (m.pairs > 0) {
        r += m.consistent / m.pairs;
        used += 1;
      }
    }
    baseRate = used ? r / used : null;
  }
  const rate = real.pairs ? real.consistent / real.pairs : null;
  return {
    pairs: real.pairs,
    consistentPairs: real.consistent,
    medianDelayMs: stats(real.delays).medianMs,
    excessRate: rate !== null && baseRate !== null ? rate - baseRate : null,
  };
}

/** Deterministic PRNG (mulberry32) so bootstrap intervals are reproducible in tests and reports. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapHalfReaction(events: readonly XauEvent[], darya: readonly SeriesPoint[], cfg: LagConfig, lastT: number): [number, number] | null {
  if (events.length < cfg.minEvents) return null;
  const r = rng(cfg.seed);
  const vals: number[] = [];
  for (let b = 0; b < cfg.bootstrapIterations; b++) {
    const sample: XauEvent[] = [];
    for (let i = 0; i < events.length; i++) sample.push(events[Math.floor(r() * events.length)] as XauEvent);
    sample.sort((a, c) => a.t - c.t);
    const h = eventStudy(sample, darya, cfg.horizonsMs, lastT).halfReactionMs;
    if (h !== null) vals.push(h);
  }
  // If many resamples cannot even locate a half-reaction, the interval is undefined.
  if (vals.length < cfg.bootstrapIterations * 0.8) return null;
  const s = stats(vals);
  vals.sort((a, c) => a - c);
  const q = (p: number) => vals[Math.min(vals.length - 1, Math.max(0, Math.round(p * (vals.length - 1))))] as number;
  void s;
  return [q(0.05), q(0.95)];
}

function oosCheck(events: readonly XauEvent[], darya: readonly SeriesPoint[], horizonMs: number, frac: number, lastT: number): OosResult {
  const usable = events.filter((e) => e.t + horizonMs <= lastT);
  const nTest = Math.floor(usable.length * frac);
  const train = usable.slice(0, usable.length - nTest);
  const test = usable.slice(usable.length - nTest);
  const xy = (ev: readonly XauEvent[]) => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const e of ev) {
      const m = daryaMove(darya, e.t, horizonMs);
      if (m === null) continue;
      xs.push(e.dx);
      ys.push(m);
    }
    return { xs, ys };
  };
  const tr = xy(train);
  const te = xy(test);
  const fit = slope(tr.xs, tr.ys);
  if (fit.beta === null || te.xs.length < 5) {
    return { trainEvents: tr.xs.length, testEvents: te.xs.length, betaTrain: fit.beta, r2Test: null, r2Train: fit.r2, directionHitRate: null, rmseLines: null, passed: false };
  }
  let sse = 0;
  let sst = 0;
  let hits = 0;
  let nz = 0;
  for (let i = 0; i < te.xs.length; i++) {
    const p = fit.beta * (te.xs[i] as number);
    const y = te.ys[i] as number;
    sse += (y - p) ** 2;
    sst += y * y;
    if (y !== 0) {
      nz += 1;
      if (Math.sign(p) === Math.sign(y)) hits += 1;
    }
  }
  const r2 = sst === 0 ? null : 1 - sse / sst;
  const hit = nz ? hits / nz : null;
  return {
    trainEvents: tr.xs.length,
    testEvents: te.xs.length,
    betaTrain: fit.beta,
    r2Test: r2,
    r2Train: fit.r2,
    directionHitRate: hit,
    rmseLines: Math.sqrt(sse / te.xs.length),
    passed: r2 !== null && r2 > 0 && hit !== null && hit > 0.5 && fit.beta > 0,
  };
}

export function resolutionLimit(xau: readonly SeriesPoint[]): ResolutionLimit {
  const pub = stats(intervals(xau.map((p) => p.t))).medianMs;
  const ch = stats(intervals(xauEvents(xau).map((e) => e.t))).medianMs;
  const delivery = stats(xau.map((p) => p.known - p.t)).medianMs;
  return {
    publicationCadenceMedianMs: pub,
    changeCadenceMedianMs: ch,
    quantizationSdMs: pub === null ? null : pub / Math.sqrt(12),
    minResolvableLagMs: pub,
    deliveryDelayMedianMs: delivery,
  };
}

/** Full lag estimate with uncertainty, quality, stability, OOS and a confidence state. */
export function estimateLag(xau: readonly SeriesPoint[], darya: readonly SeriesPoint[], nowUtcMs: number, cfg: LagConfig = DEFAULT_LAG_CONFIG): LagEstimate {
  const reasons: string[] = [];
  const flags: LagFlag[] = [];
  const start = Math.max(xau[0]?.t ?? Infinity, darya[0]?.t ?? Infinity);
  const end = Math.min(xau[xau.length - 1]?.t ?? -Infinity, darya[darya.length - 1]?.t ?? -Infinity);
  const lastDaryaT = darya[darya.length - 1]?.t ?? -Infinity;
  const events = xauEvents(xau).filter((e) => e.t >= start && e.t <= end);
  const daryaChanges = Math.max(0, darya.filter((p) => p.t >= start && p.t <= end).length - 1);
  const resolution = resolutionLimit(xau);
  const cc = Number.isFinite(start) && Number.isFinite(end) && end > start ? cfg.gridStepsMs.map((s) => crossCorrelation(xau, darya, s, cfg.maxLagMs, start, end)) : [];
  const es = eventStudy(events, darya, cfg.horizonsMs, lastDaryaT);
  const co = coOccurrence(events, darya, cfg.maxLagMs);
  const lag = es.halfReactionMs;
  const interval = bootstrapHalfReaction(events, darya, cfg, lastDaryaT);
  const horizonForOos = lag === null ? 60_000 : Math.max(5_000, Math.min(cfg.maxLagMs, Math.round((lag * 2) / 5_000) * 5_000));
  const oos = oosCheck(events, darya, horizonForOos, cfg.oosFraction, lastDaryaT);

  // Rolling lag on consecutive windows.
  const rolling: number[] = [];
  if (Number.isFinite(start) && Number.isFinite(end)) {
    for (let w = start; w + cfg.rollingWindowMs <= end; w += cfg.rollingWindowMs / 2) {
      const ev = events.filter((e) => e.t >= w && e.t < w + cfg.rollingWindowMs);
      if (ev.length < Math.max(10, cfg.minEvents / 3)) continue;
      const h = eventStudy(ev, darya, cfg.horizonsMs, Math.min(lastDaryaT, w + cfg.rollingWindowMs + cfg.maxLagMs)).halfReactionMs;
      if (h !== null) rolling.push(h);
    }
  }
  const rs = stats(rolling);
  const iqr = rs.n >= 3 && rs.p90Ms !== null && rs.p10Ms !== null ? quartileSpread(rolling) : null;
  // Two halves must agree within the interval width limit.
  const halfIdx = Math.floor(events.length / 2);
  const h1 = eventStudy(events.slice(0, halfIdx), darya, cfg.horizonsMs, lastDaryaT).halfReactionMs;
  const h2 = eventStudy(events.slice(halfIdx), darya, cfg.horizonsMs, lastDaryaT).halfReactionMs;
  const blocksAgree = h1 === null || h2 === null ? null : Math.abs(h1 - h2) <= cfg.maxIntervalWidthMs / 2;

  const best = cc.find((c) => c.stepMs === 5_000) ?? cc[0];
  const r2AtLag = lag === null ? null : (es.betaByHorizon.reduce<{ d: number; r2: number | null }>((acc, r) => (Math.abs(r.horizonMs - lag) < acc.d ? { d: Math.abs(r.horizonMs - lag), r2: r.r2 } : acc), { d: Infinity, r2: null }).r2);

  let confidence: LagConfidence = "OK";
  if (events.length < cfg.minEvents) {
    confidence = "INSUFFICIENT_DATA";
    reasons.push(`تعداد رویدادهای تغییر اونس (${events.length}) کمتر از حداقل ${cfg.minEvents} است.`);
  } else if (lag === null || es.plateauBeta === null || !(es.plateauBeta > 0) || best?.bestCorr == null || best.threshold === null || best.bestCorr < best.threshold) {
    confidence = "NOT_SIGNIFICANT";
    reasons.push("واکنش مظنه به تغییرات اونس از نظر آماری معنادار نیست.");
  } else if (interval === null || interval[1] - interval[0] > cfg.maxIntervalWidthMs) {
    confidence = "UNCERTAIN";
    reasons.push("بازهٔ عدم‌قطعیت تأخیر بیش از حد پهن است.");
  } else if ((iqr !== null && iqr > cfg.maxRollingIqrMs) || blocksAgree === false) {
    confidence = "UNSTABLE";
    reasons.push("تأخیر در پنجره‌های متوالی پایدار نیست.");
  } else if (!oos.passed) {
    confidence = "OOS_FAILED";
    reasons.push("مدل در دادهٔ خارج از دورهٔ کالیبراسیون عملکرد قابل‌قبول ندارد.");
  }
  const C = resolution.minResolvableLagMs;
  if (C !== null && (lag === null || (interval ? interval[0] : lag) < C)) {
    flags.push("RESOLUTION_LIMITED");
    reasons.push(`وضوح منبع اونس حدود ${Math.round(C / 1000)} ثانیه است؛ تأخیر کوتاه‌تر از این قابل‌تشخیص نیست (انحراف معیار کوانتیزه‌شدن ≈ ${Math.round((resolution.quantizationSdMs ?? 0) / 1000)} ثانیه).`);
  }
  if (best?.bestLagMs != null && best.bestLagMs < 0) flags.push("DARYA_LEADS_PUBLICATION");
  if (daryaChanges < cfg.minEvents) flags.push("FEW_DARYA_CHANGES");
  if (lag !== null && resolution.deliveryDelayMedianMs !== null && lag <= resolution.deliveryDelayMedianMs) {
    flags.push("NOT_ACTIONABLE_AFTER_DELIVERY");
    reasons.push("تأخیر برآوردی از تأخیر رسیدن دادهٔ اونس کمتر است؛ پیش از رسیدن داده، واکنش انجام شده است.");
  }
  return {
    lagMs: lag,
    impliedLagVsMoveMs: lag === null || resolution.publicationCadenceMedianMs === null ? null : lag + resolution.publicationCadenceMedianMs / 2,
    intervalMs: interval,
    validEvents: events.length,
    daryaChanges,
    fitQuality: { r2AtLag, peakCorr: best?.bestCorr ?? null, corrThreshold: best?.threshold ?? null },
    stability: { rollingLagsMs: rolling, iqrMs: iqr, blocksAgree },
    crossCorr: cc.map((c) => ({ ...c, corrByLag: c.corrByLag.filter((_, i) => i % Math.max(1, Math.floor(c.corrByLag.length / 73)) === 0) })),
    eventStudy: es,
    coOccurrence: co,
    oos,
    resolution,
    calibratedAtUtcMs: nowUtcMs,
    confidence,
    flags,
    reasonsFa: reasons,
  };
}

function quartileSpread(v: readonly number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const q = (p: number) => {
    const pos = (s.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return (s[lo] as number) + ((s[hi] as number) - (s[lo] as number)) * (pos - lo);
  };
  return q(0.75) - q(0.25);
}

/** Trading-time lookup (known ≤ t) re-exported for strategy code. */
export { asOfIndex };
