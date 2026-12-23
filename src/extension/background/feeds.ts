/**
 * Service-worker feed hub (1.1 remediation §3–§4): owns the real-time XAU providers, the FX providers
 * and their configuration. chrome.* free so it is unit-testable; the service worker injects storage
 * and the WebSocket constructor.
 *
 * Keys: entered by the OWNER in the extension POPUP (an extension page, not the injected panel —
 * the panel lives inside daryagold.com's page, where site scripts can observe keystrokes) and stored in
 * chrome.storage.local under `dg.sourceKeys.v1`. They are never put in the repository, logs, exports,
 * messages to the page or error texts; `status()` reports only whether a key is present.
 *
 * Recording: only events of the currently selected XAU provider are recorded, under its own sourceId;
 * the analysis uses one source at a time (the newest row's source), never a mix.
 * FX: kept in memory (last 3 h) — a service-worker restart loses it, which the panel shows as "no FX".
 */
import type { TypedStore } from "../../storage/kv";
import { GoldpriceProvider } from "../../core/market-data/providers/goldprice-provider";
import { TiingoFxProvider } from "../../core/market-data/providers/secondary-provider";
import { OkxIndexProvider } from "../../core/market-data/providers/okx-index-provider";
import { TalasanjStream, TALASANJ_ATTRIBUTION, type StreamFetch, type TalasanjSnapshot, type TalasanjState } from "../../core/market-data/providers/talasanj";
import { ProviderManager, type FeedStatus } from "../../core/market-data/providers/provider-manager";
import type { PriceEvent, SnapshotFetch, WsFactory } from "../../core/market-data/providers/provider-interface";
import { WallexUsdtProvider, wallexToFx } from "../../core/market-data/fx/fx-sources";
import { DEFAULT_FX_VALIDATION, FX_TYPE_FA, validateFx, type FxRate, type FxRateType, type FxSide, type ValidatedFx } from "../../core/market-data/fx/fx-rate";
import type { OunceQuote } from "../../core/market-data/types";

export const FEED_KEYS = { sourceKeys: "dg.sourceKeys.v1", fxConfig: "dg.fxConfig.v1", sourceToggles: "dg.sourceToggles.v1" } as const;

export interface SourceKeys {
  readonly goldprice?: string;
  readonly tiingo?: string;
  /** Talasanj free key (Telegram bot @taalasanj_bot); reference feed only. */
  readonly talasanj?: string;
}

/** Key-less sources the OWNER switches on in the popup (terms / jurisdiction are the owner's call). */
export interface SourceToggles {
  /** OKX public XAU-USD index WebSocket (no key). Off by default. */
  readonly okxIndex: boolean;
}
export const DEFAULT_SOURCE_TOGGLES: SourceToggles = { okxIndex: false };
const isToggles = (x: unknown): x is SourceToggles => typeof x === "object" && x !== null;

/** Talasanj reference status (display only; never the analysis XAU source). */
export interface ReferenceStatus {
  readonly state: TalasanjState;
  readonly ounceUsd: number | null;
  readonly mazanehToman: number | null;
  readonly usdToman: number | null;
  readonly receivedAtUtcMs: number | null;
  readonly ounceChangeMedianMs: number | null;
  readonly lastError: string | null;
  readonly attribution: { readonly textFa: string; readonly url: string };
  readonly noteFa: string;
}

export interface FxConfig {
  /** The ONE rate type the fair-value model uses; null ⇒ no FX ⇒ no automatic signal. */
  readonly modelRateType: FxRateType | null;
  readonly modelSide: FxSide | null;
  /** Public Wallex USDT/TMN WebSocket (a USDT proxy, NOT the dollar). Off unless the owner enables it. */
  readonly wallexUsdtEnabled: boolean;
}

export const DEFAULT_FX_CONFIG: FxConfig = { modelRateType: null, modelSide: null, wallexUsdtEnabled: false };

const isKeys = (x: unknown): x is SourceKeys => typeof x === "object" && x !== null;
const isFxConfig = (x: unknown): x is FxConfig => typeof x === "object" && x !== null && "wallexUsdtEnabled" in x;

export interface FxStatus {
  readonly modelRateType: FxRateType | null;
  readonly modelRateTypeFa: string;
  readonly latest: ValidatedFx | null;
  readonly sources: readonly { readonly sourceId: string; readonly state: string; readonly rateTypeFa: string }[];
  readonly noteFa: string;
}

export interface FeedsPublicStatus {
  readonly xau: FeedStatus;
  readonly fx: FxStatus;
  readonly keysPresent: { readonly goldprice: boolean; readonly tiingo: boolean; readonly talasanj: boolean };
  readonly toggles: SourceToggles;
  readonly reference: ReferenceStatus;
}

export class FeedHub {
  private keys: SourceKeys = {};
  private fxCfg: FxConfig = DEFAULT_FX_CONFIG;
  private toggles: SourceToggles = DEFAULT_SOURCE_TOGGLES;
  readonly okx: OkxIndexProvider;
  readonly talasanj: TalasanjStream;
  private talSnap: TalasanjSnapshot | null = null;
  readonly goldprice: GoldpriceProvider;
  readonly tiingo: TiingoFxProvider;
  readonly wallex: WallexUsdtProvider;
  readonly manager: ProviderManager;
  private fx: FxRate[] = [];
  private loaded = false;

  constructor(
    private readonly deps: { kv: TypedStore; ws: WsFactory; snapshotFetch?: SnapshotFetch; streamFetch?: StreamFetch; now?: () => number; record: (q: OunceQuote) => Promise<void>; log?: (code: string, text: string) => void },
  ) {
    const common = { ws: deps.ws, ...(deps.snapshotFetch ? { snapshotFetch: deps.snapshotFetch } : {}), ...(deps.log ? { log: deps.log } : {}) };
    this.okx = new OkxIndexProvider(() => this.toggles.okxIndex === true, common);
    this.goldprice = new GoldpriceProvider(() => this.keys.goldprice ?? null, common);
    this.tiingo = new TiingoFxProvider(() => this.keys.tiingo ?? null, common);
    this.wallex = new WallexUsdtProvider(common);
    this.talasanj = new TalasanjStream(() => this.keys.talasanj ?? null, { open: deps.streamFetch ?? (() => Promise.resolve({ status: 0 })), ...(deps.now ? { now: deps.now } : {}), ...(deps.log ? { log: deps.log } : {}) });
    this.talasanj.onSnapshot((s) => {
      this.talSnap = s;
      if (s.usd) this.onFx(s.usd); // typed UNKNOWN: visible, never usable as the model's rate type
    });
    // Order = preference when several are LIVE with measured OK quality: the key-less OKX index first.
    this.manager = new ProviderManager([this.okx, this.goldprice, this.tiingo], deps.now ?? Date.now);
    for (const p of [this.okx, this.goldprice, this.tiingo]) p.onEvent((e) => void this.onXau(e));
    this.wallex.onEvent((e) => this.onFx(wallexToFx(e)));
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Loads keys/config and starts what is configured (idempotent; single connection per provider). */
  async ensure(): Promise<void> {
    if (!this.loaded) await this.reload();
    this.manager.ensureStarted();
    if (this.fxCfg.wallexUsdtEnabled) this.wallex.start();
    if (this.keys.talasanj && this.deps.streamFetch) this.talasanj.start();
  }

  /** Re-reads keys/config (storage changed): restarts providers whose key changed. */
  async reload(): Promise<void> {
    const prev = this.keys;
    this.keys = (await this.deps.kv.read(FEED_KEYS.sourceKeys, isKeys)) ?? {};
    this.fxCfg = { ...DEFAULT_FX_CONFIG, ...((await this.deps.kv.read(FEED_KEYS.fxConfig, isFxConfig)) ?? {}) };
    const prevT = this.toggles;
    this.toggles = { ...DEFAULT_SOURCE_TOGGLES, ...((await this.deps.kv.read(FEED_KEYS.sourceToggles, isToggles)) ?? {}) };
    this.loaded = true;
    if (prevT.okxIndex !== this.toggles.okxIndex) this.okx.restart();
    if (prev.goldprice !== this.keys.goldprice) this.goldprice.restart();
    if (prev.tiingo !== this.keys.tiingo) this.tiingo.restart();
    if (prev.talasanj !== this.keys.talasanj) {
      if (this.keys.talasanj) this.talasanj.restart();
      else this.talasanj.stop();
    }
    if (!this.fxCfg.wallexUsdtEnabled) this.wallex.stop();
  }

  /** Publication time of the last RECORDED event per source (1.2 recording thinning). */
  private lastRecorded = new Map<string, number>();
  /**
   * 1.2: a sub-second source (OKX index ≈ 0.23 s) is recorded at most once per `RECORD_MIN_INTERVAL_MS` of
   * provider time (the newest event of each interval wins). This bounds storage/analysis cost and sets the
   * analysis's resolution floor to ≈ 1 s, which the lag report states; the live display is not thinned.
   */
  static readonly RECORD_MIN_INTERVAL_MS = 1000;

  private async onXau(e: PriceEvent): Promise<void> {
    const st = this.manager.status();
    if (st.selected !== e.sourceId || e.flags.includes("SNAPSHOT")) return;
    if (e.publishedAtUtcMs !== null) {
      const prev = this.lastRecorded.get(e.sourceId);
      if (prev !== undefined && e.publishedAtUtcMs - prev < FeedHub.RECORD_MIN_INTERVAL_MS && e.publishedAtUtcMs >= prev) return;
      this.lastRecorded.set(e.sourceId, e.publishedAtUtcMs);
    }
    try {
      await this.deps.record({
        sourceId: e.sourceId,
        sourceName: e.sourceId,
        price: e.price,
        kind: e.bid !== null && e.ask !== null ? "MID" : "DISPLAYED_INDICATIVE",
        bid: e.bid,
        ask: e.ask,
        updatedAtUtcMs: e.publishedAtUtcMs, // provider publication time; null stays null (flagged)
        receivedAtUtcMs: e.receivedAtUtcMs,
      });
    } catch {
      this.deps.log?.("RECORD_FAIL", "ثبت رویداد اونس ناموفق بود");
    }
  }

  private onFx(r: FxRate): void {
    this.fx.push(r);
    const cutoff = this.now() - 3 * 3600_000;
    if (this.fx.length > 5000 || (this.fx[0] && this.fx[0].receivedAtUtcMs < cutoff)) this.fx = this.fx.filter((x) => x.receivedAtUtcMs >= cutoff).slice(-5000);
  }

  /** FX series for the model (only the configured type; empty when none chosen). */
  fxSeries(): readonly FxRate[] {
    const t = this.fxCfg.modelRateType;
    return t ? this.fx.filter((r) => r.rateType === t && (this.fxCfg.modelSide === null || r.side === this.fxCfg.modelSide)) : [];
  }

  fxConfig(): FxConfig {
    return this.fxCfg;
  }

  /** Measured source error in lines for the signal (β × |Δprice| between two LIVE sources), or null. */
  sourceErrorLines(betaLinesPerUsd: number): number | null {
    const c = this.manager.status().comparison;
    return c && c.comparable && c.divergenceUsd !== null ? Math.abs(c.divergenceUsd) * betaLinesPerUsd : null;
  }

  status(): FeedsPublicStatus {
    const now = this.now();
    const last = this.fx[this.fx.length - 1] ?? null;
    const cfg = { ...DEFAULT_FX_VALIDATION, modelRateType: this.fxCfg.modelRateType, modelSide: this.fxCfg.modelSide };
    const latest = last ? validateFx(last, now, cfg) : null;
    return {
      xau: this.manager.status(),
      fx: {
        modelRateType: this.fxCfg.modelRateType,
        modelRateTypeFa: this.fxCfg.modelRateType ? FX_TYPE_FA[this.fxCfg.modelRateType] : "انتخاب نشده — مدل بدون ارز (بدون سیگنال خودکار)",
        latest,
        sources: [
          { sourceId: this.wallex.sourceId, state: this.fxCfg.wallexUsdtEnabled ? this.wallex.status().state : "OFF", rateTypeFa: FX_TYPE_FA.USDT_EXCHANGE },
          { sourceId: "talasanj/usd", state: this.keys.talasanj ? this.talasanj.status().state : "OFF", rateTypeFa: `${FX_TYPE_FA.UNKNOWN} («دلار تهران»؛ نقدی/فردایی مشخص نشده)` },
        ],
        noteFa: "منبع معتبر و عملیاتی USD/IRR هنوز تأیید نشده است؛ نوسان (کلید در query string) غیرفعال است. تتر (USDT) نرخ دلار نیست.",
      },
      keysPresent: { goldprice: !!this.keys.goldprice, tiingo: !!this.keys.tiingo, talasanj: !!this.keys.talasanj },
      toggles: this.toggles,
      reference: this.referenceStatus(),
    };
  }

  private referenceStatus(): ReferenceStatus {
    const ts = this.talasanj.status();
    const s = this.talSnap;
    return {
      state: this.keys.talasanj ? ts.state : "OFF",
      ounceUsd: s?.ounceUsd ?? null,
      mazanehToman: s?.mazanehToman ?? null,
      usdToman: s?.usd?.value ?? null,
      receivedAtUtcMs: s?.receivedAtUtcMs ?? null,
      ounceChangeMedianMs: ts.ounceChangeMedianMs,
      lastError: ts.lastError,
      attribution: TALASANJ_ATTRIBUTION,
      noteFa: "طلاسنج فقط مرجع نمایشی است (حدود ۲۰ ثانیه، اونس بدون زمان انتشار، طبق قوانین خودش برای اجرای معامله مناسب نیست) و هرگز منبع تحلیل تأخیر یا سیگنال نمی‌شود.",
    };
  }
}
