/**
 * Provider manager (spec §3.4–§3.6). Owns one instance of each configured provider, starts each at
 * most once (single connection), selects the primary from MEASURED health and decides whether a
 * price may be shown as live and whether new signals may be produced.
 *
 * Rules:
 *  - "live" label and new signals ONLY when the selected provider is LIVE, its last accepted event is
 *    fresh by its PUBLISH time (≤ freshMs; receive time is never used for this), not stale, and its
 *    measured quality is OK. An UNVERIFIED source (not enough measured data) is never operational;
 *  - on an outage / market close / staleness: no live label, no new signals — the last price may be
 *    shown with its age and a warning, never as a current price;
 *  - when two sources are LIVE their latest events are compared; a divergence above the threshold
 *    blocks signals (SOURCE_DIVERGENCE) until they agree again.
 *  - no HTTP polling is used to imitate real time.
 */
import type { MarketDataProvider, PriceEvent, ProviderStatus } from "./provider-interface";
import { SourceComparator, type Comparison } from "./source-comparison";

export type FeedBlock = "NO_PROVIDER_CONFIGURED" | "NOT_CONNECTED" | "MARKET_CLOSED" | "QUALITY_UNVERIFIED" | "QUALITY_DEGRADED" | "NO_DATA" | "PUBLISH_TIME_MISSING" | "STALE" | "SOURCE_DIVERGENCE";

export const FEED_BLOCK_FA: Readonly<Record<FeedBlock, string>> = {
  NO_PROVIDER_CONFIGURED: "هیچ منبع لحظه‌ای پیکربندی نشده (کلید API وارد نشده است)",
  NOT_CONNECTED: "منبع لحظه‌ای وصل نیست",
  MARKET_CLOSED: "بازار جهانی بسته است",
  QUALITY_UNVERIFIED: "کیفیت منبع هنوز با دادهٔ واقعی اندازه‌گیری نشده است",
  QUALITY_DEGRADED: "کیفیت اندازه‌گیری‌شدهٔ منبع کمتر از حداقل لازم است",
  NO_DATA: "هنوز قیمتی دریافت نشده است",
  PUBLISH_TIME_MISSING: "زمان انتشار منبع موجود نیست",
  STALE: "دادهٔ منبع کهنه است",
  SOURCE_DIVERGENCE: "اختلاف دو منبع بیش از حد مجاز است",
};

export interface FeedStatus {
  readonly selected: string | null;
  readonly liveLabel: boolean;
  readonly signalsAllowed: boolean;
  readonly blocksFa: readonly string[];
  readonly blocks: readonly FeedBlock[];
  readonly latest: PriceEvent | null;
  readonly ageMs: number | null;
  readonly providers: readonly ProviderStatus[];
  readonly comparison: Comparison | null;
}

export class ProviderManager {
  private readonly started = new Set<string>();
  readonly comparator: SourceComparator;
  private lastComparison: Comparison | null = null;

  constructor(
    private readonly providers: readonly MarketDataProvider[],
    private readonly now: () => number,
    private readonly opts: { freshMs?: number; maxSkewMs?: number; maxDivergenceBps?: number } = {},
  ) {
    this.comparator = new SourceComparator(opts.maxSkewMs ?? 2000, opts.maxDivergenceBps ?? 10);
    for (const p of providers) p.onEvent(() => this.compareLatest());
  }

  /** Starts each provider once; repeated calls never open a second connection. */
  ensureStarted(): void {
    for (const p of this.providers) {
      if (this.started.has(p.sourceId) && p.status().state !== "DISCONNECTED") continue;
      this.started.add(p.sourceId);
      p.start();
    }
  }

  stopAll(): void {
    for (const p of this.providers) p.stop();
    this.started.clear();
  }

  private compareLatest(): void {
    const live = this.providers.map((p) => p.status()).filter((s) => s.state === "LIVE" && s.lastEvent);
    if (live.length >= 2) this.lastComparison = this.comparator.add((live[0] as ProviderStatus).lastEvent as PriceEvent, (live[1] as ProviderStatus).lastEvent as PriceEvent);
  }

  status(): FeedStatus {
    const now = this.now();
    const freshMs = this.opts.freshMs ?? 5000;
    const st = this.providers.map((p) => p.status());
    const configured = st.filter((s) => s.state !== "NOT_CONFIGURED");
    const blocks: FeedBlock[] = [];
    let selected: ProviderStatus | null = null;
    if (!configured.length) blocks.push("NO_PROVIDER_CONFIGURED");
    else {
      selected = configured.find((s) => s.state === "LIVE" && s.quality === "OK") ?? configured.find((s) => s.state === "LIVE") ?? configured[0] ?? null;
      const s = selected as ProviderStatus;
      if (s.state === "MARKET_CLOSED") blocks.push("MARKET_CLOSED");
      else if (s.state !== "LIVE") blocks.push("NOT_CONNECTED");
      if (s.state === "LIVE" && s.quality === "UNVERIFIED") blocks.push("QUALITY_UNVERIFIED");
      if (s.state === "LIVE" && s.quality === "DEGRADED") blocks.push("QUALITY_DEGRADED");
      const e = s.lastEvent;
      if (!e) blocks.push("NO_DATA");
      else if (e.publishedAtUtcMs === null) blocks.push("PUBLISH_TIME_MISSING");
      else if (now - e.publishedAtUtcMs > freshMs || e.isStale) blocks.push("STALE");
    }
    const live = st.filter((s) => s.state === "LIVE");
    if (live.length >= 2 && this.lastComparison?.divergent) blocks.push("SOURCE_DIVERGENCE");
    const latest = selected?.lastEvent ?? null;
    const ok = blocks.length === 0;
    return {
      selected: selected?.sourceId ?? null,
      liveLabel: ok,
      signalsAllowed: ok,
      blocks,
      blocksFa: blocks.map((b) => FEED_BLOCK_FA[b]),
      latest,
      ageMs: latest && latest.publishedAtUtcMs !== null ? now - latest.publishedAtUtcMs : null,
      providers: st,
      comparison: this.lastComparison,
    };
  }
}
