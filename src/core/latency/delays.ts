/**
 * Delay decomposition (1.1 spec §5.2 / §5.5; 1.2 live display). Pure and deterministic.
 *
 *   FeedDelay              = T_xau_receive − T_xau_publish
 *   ObservedReactionDelay  = T_site_observed − T_xau_publish
 *   ActionableDelay        = T_site_observed − T_xau_receive   (what is left after the ounce reached us)
 *
 * Two independent estimates of the reaction delay are reported:
 *  - half-reaction time (event study, `estimateLag`, bootstrap interval) — robust to partial moves;
 *  - first same-direction reaction per ISOLATED ounce event (event level, bootstrap interval of the median).
 *
 * NOT "100 % exact", by construction:
 *  - the ounce's true move time is only known to within its publication cadence (resolution floor);
 *  - the site's change is the time the extension OBSERVED the DOM change (MutationObserver + 250 ms
 *    throttle), not the site's internal timestamp;
 *  - FeedDelay mixes network delay with the offset between this computer's clock and the provider's.
 * Every number therefore carries an interval, the sample size and the floor below which it cannot resolve.
 */
import { rng, xauEvents, type LagEstimate, type XauEvent } from "./lag";
import type { SeriesPoint } from "../market-data/align";

export interface DelayStat {
  readonly medianMs: number | null;
  /** 90 % bootstrap interval of the median. */
  readonly ciMs: readonly [number, number] | null;
  readonly n: number;
}

export interface DelayDecomposition {
  readonly feedDelay: DelayStat;
  readonly observedReactionDelay: {
    readonly halfReactionMs: number | null;
    readonly halfReactionCiMs: readonly [number, number] | null;
    readonly firstReaction: DelayStat;
  };
  readonly actionableDelay: { readonly estimateMs: number | null; readonly ciMs: readonly [number, number] | null };
  /** Ounce publication cadence (median): lags shorter than this are not resolvable. */
  readonly xauResolutionFloorMs: number | null;
  /** DOM observation granularity (throttle) of the site price. */
  readonly siteObservationFloorMs: number;
  readonly combinedFloorMs: number | null;
  readonly exactnessFa: string;
}

export interface ReactionPair {
  readonly xauPublishUtcMs: number;
  readonly xauReceiveUtcMs: number;
  readonly dx: number;
  readonly siteObservedUtcMs: number | null;
  readonly siteDelta: number | null;
  readonly observedReactionMs: number | null;
  readonly actionableMs: number | null;
}

const median = (v: readonly number[]): number | null => {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};

/** Median with a deterministic 90 % percentile-bootstrap interval. */
export function medianWithCi(v: readonly number[], iterations = 200, seed = 4242): DelayStat {
  const m = median(v);
  if (m === null) return { medianMs: null, ciMs: null, n: 0 };
  if (v.length < 5) return { medianMs: m, ciMs: null, n: v.length };
  const r = rng(seed);
  const meds: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const s: number[] = [];
    for (let j = 0; j < v.length; j++) s.push(v[Math.floor(r() * v.length)] as number);
    meds.push(median(s) as number);
  }
  meds.sort((a, b) => a - b);
  return { medianMs: m, ciMs: [meds[Math.floor(0.05 * (iterations - 1))] as number, meds[Math.ceil(0.95 * (iterations - 1))] as number], n: v.length };
}

/**
 * For each ISOLATED ounce change event (|dx| ≥ minAbsDx and no other such event in the preceding
 * `isolationMs`): the first site change after the ounce PUBLICATION whose sign matches dx, searched only
 * until the next such event (or maxLagMs) — so a reaction to an earlier move is not credited to this one.
 * Site points use t = observation time. Dense, overlapping moves are left to the event-study half-reaction.
 */
export function reactionPairs(events: readonly XauEvent[], site: readonly SeriesPoint[], maxLagMs: number, minAbsDx: number, isolationMs = 15_000): ReactionPair[] {
  const out: ReactionPair[] = [];
  const sig = events.filter((e) => Math.abs(e.dx) >= minAbsDx);
  let j = 0;
  for (let i = 0; i < sig.length; i++) {
    const e = sig[i] as XauEvent;
    const prev = i > 0 ? (sig[i - 1] as XauEvent) : null;
    if (prev && e.t - prev.t < isolationMs) continue;
    const next = i + 1 < sig.length ? (sig[i + 1] as XauEvent) : null;
    const horizon = Math.min(maxLagMs, next ? next.t - e.t : maxLagMs);
    while (j < site.length && (site[j] as SeriesPoint).t <= e.t) j++;
    let hit: { t: number; d: number } | null = null;
    for (let k = Math.max(1, j); k < site.length; k++) {
      const p = site[k] as SeriesPoint;
      if (p.t - e.t > horizon) break;
      const d = p.v - (site[k - 1] as SeriesPoint).v;
      if (d !== 0 && Math.sign(d) === Math.sign(e.dx)) {
        hit = { t: p.t, d };
        break;
      }
    }
    out.push({
      xauPublishUtcMs: e.t,
      xauReceiveUtcMs: e.known,
      dx: e.dx,
      siteObservedUtcMs: hit?.t ?? null,
      siteDelta: hit?.d ?? null,
      observedReactionMs: hit ? hit.t - e.t : null,
      actionableMs: hit ? hit.t - e.known : null,
    });
  }
  return out;
}

export function decomposeDelays(
  xau: readonly SeriesPoint[],
  site: readonly SeriesPoint[],
  lag: Pick<LagEstimate, "lagMs" | "intervalMs" | "resolution">,
  opts: { maxLagMs?: number; minAbsDx?: number; isolationMs?: number; siteObservationFloorMs?: number } = {},
): { decomposition: DelayDecomposition; pairs: ReactionPair[] } {
  // Last 2 000 publications only (bounded cost; the feed delay is a recent-network property).
  const feed = medianWithCi(xau.slice(-2000).map((p) => p.known - p.t).filter((x) => Number.isFinite(x)));
  const ev = xauEvents(xau);
  const absDx = ev.map((e) => Math.abs(e.dx)).sort((a, b) => a - b);
  // Default: ignore the smallest half of moves (noise the site cannot be expected to follow).
  const minAbsDx = opts.minAbsDx ?? (absDx.length ? (absDx[absDx.length >> 1] as number) : 0);
  const pairs = reactionPairs(ev, site, opts.maxLagMs ?? 180_000, minAbsDx, opts.isolationMs ?? 15_000);
  const first = medianWithCi(pairs.map((p) => p.observedReactionMs).filter((x): x is number => x !== null));
  const fd = feed.medianMs;
  const ord = lag.lagMs ?? first.medianMs;
  const ordCi = lag.lagMs !== null ? lag.intervalMs : first.ciMs;
  const actionable = ord === null || fd === null ? null : ord - fd;
  const actionableCi: readonly [number, number] | null = ordCi && feed.ciMs ? [ordCi[0] - feed.ciMs[1], ordCi[1] - feed.ciMs[0]] : null;
  const xr = lag.resolution.publicationCadenceMedianMs;
  const sf = opts.siteObservationFloorMs ?? 250;
  return {
    decomposition: {
      feedDelay: feed,
      observedReactionDelay: { halfReactionMs: lag.lagMs, halfReactionCiMs: lag.intervalMs, firstReaction: first },
      actionableDelay: { estimateMs: actionable, ciMs: actionableCi },
      xauResolutionFloorMs: xr,
      siteObservationFloorMs: sf,
      combinedFloorMs: xr === null ? null : Math.max(xr, sf),
      exactnessFa:
        "تأخیر «برآورد» است، نه عدد ۱۰۰٪ دقیق: زمان واقعی حرکت اونس فقط با دقت فاصلهٔ انتشار منبع اونس معلوم است، زمان تغییر سایت زمان مشاهدهٔ تغییر در صفحه است (نه زمان داخلی سرور سایت) و تأخیر منبع شامل اختلاف ساعت این رایانه با منبع است. هر عدد با بازهٔ اطمینان، تعداد رویداد و کف وضوح گزارش می‌شود.",
    },
    pairs,
  };
}
