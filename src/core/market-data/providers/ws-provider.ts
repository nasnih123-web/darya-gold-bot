/**
 * Shared WebSocket connection management for real-time providers (spec §3.5). Pure logic; the socket,
 * clock and snapshot fetch are injected, so the whole lifecycle runs against FIXTURE servers in tests.
 *
 *  - ONE connection per provider: start() is a no-op while a socket is open or opening;
 *  - reconnect with exponential backoff + jitter, reset after a healthy session;
 *  - terminal close codes / protocol errors (auth, plan, quota) are never retried automatically;
 *  - heartbeat watchdog: no frame (tick, heartbeat, pong) for `heartbeatTimeoutMs` ⇒ the connection is
 *    treated as dead, closed and reconnected; an application ping is sent every `pingEveryMs`;
 *  - after every (re)connection the provider takes ONE REST snapshot (if it supports it) — never a
 *    polling loop — and flags it SNAPSHOT so it does not count as a live tick;
 *  - every quote goes through EventValidator (duplicate / out-of-order / future / clock jump / stale);
 *  - receive time is stamped on arrival and never written into the publish/source timestamps.
 *
 * MV3 service-worker suspension: Chrome ≥ 116 keeps a service worker alive while a WebSocket exchanges
 * messages (each message resets the idle timer); the provider pings every 20 s and goldprice.dev sends
 * a heartbeat every ~20 s when idle. If the worker is nevertheless stopped, the socket dies with it;
 * the next message from the page restarts the worker and the provider manager reconnects (single
 * connection, fresh snapshot). The gap is visible as DISCONNECTED/RECONNECTING, never as "live".
 */
import { realClock, type ConnectionState, type MarketDataProvider, type PriceEvent, type ProviderClock, type ProviderStatus, type RawQuote, type SnapshotFetch, type WsFactory, type WsLike } from "./provider-interface";
import { EventValidator, SourceHealth, type QualityThresholds, type ValidatorConfig } from "./source-health";

export interface WsProviderOptions {
  readonly ws: WsFactory;
  readonly clock?: ProviderClock;
  readonly snapshotFetch?: SnapshotFetch;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly pingEveryMs?: number;
  /** A session that lasted this long resets the backoff. */
  readonly healthySessionMs?: number;
  readonly validator?: ValidatorConfig;
  readonly quality?: QualityThresholds;
  readonly random?: () => number;
  readonly log?: (code: string, text: string) => void;
}

export type FrameResult =
  | { readonly kind: "quotes"; readonly quotes: readonly RawQuote[] }
  | { readonly kind: "state"; readonly state: ConnectionState; readonly note?: string }
  | { readonly kind: "send"; readonly frames: readonly string[] }
  | { readonly kind: "terminal"; readonly error: string }
  | { readonly kind: "ignore" };

export abstract class WsProvider implements MarketDataProvider {
  abstract readonly sourceId: string;
  abstract readonly displayName: string;
  abstract readonly symbol: string;
  protected abstract readonly url: string;
  /** Close codes that must never be retried automatically. */
  protected readonly terminalCloseCodes: readonly number[] = [];

  /** Frames to send right after the socket opens (auth / subscribe). */
  protected abstract onOpenFrames(): string[];
  /** Interprets one parsed JSON frame. */
  protected abstract onFrame(frame: unknown): FrameResult[];
  /** Application ping frame (or null for none). */
  protected pingFrame(): string | null {
    return null;
  }
  /** One REST snapshot after (re)connection, or null when the provider has none. */
  protected snapshotRequest(): { url: string; headers: Record<string, string> } | null {
    return null;
  }
  protected parseSnapshot(json: unknown): RawQuote | null {
    void json;
    return null;
  }

  protected readonly clock: ProviderClock;
  private sock: WsLike | null = null;
  private st: ConnectionState = "DISCONNECTED";
  private wanted = false;
  private attempt = 0;
  private reconnects = 0;
  private openedAtMono: number | null = null;
  private reconnectTimer: unknown = null;
  private watchdog: unknown = null;
  private pinger: unknown = null;
  private lastError: string | null = null;
  private lastMessageAt: number | null = null;
  private lastEvent: PriceEvent | null = null;
  private seq = 0;
  private readonly listeners: ((e: PriceEvent) => void)[] = [];
  readonly validator: EventValidator;
  readonly health: SourceHealth;
  /** Number of sockets ever created (tests: single-connection guarantee). */
  socketsCreated = 0;

  constructor(protected readonly opts: WsProviderOptions) {
    this.clock = opts.clock ?? realClock;
    this.validator = new EventValidator(opts.validator);
    this.health = new SourceHealth(opts.quality);
  }

  protected get backoffBaseMs(): number {
    return this.opts.backoffBaseMs ?? 1000;
  }

  onEvent(cb: (e: PriceEvent) => void): void {
    this.listeners.push(cb);
  }

  /** Whether the provider can run at all (e.g. an API key is present). */
  protected configured(): boolean {
    return true;
  }

  start(): void {
    if (!this.configured()) {
      this.st = "NOT_CONFIGURED";
      return;
    }
    if (this.st === "STOPPED_TERMINAL") return; // needs a new key / explicit restart
    this.wanted = true;
    if (this.sock || this.reconnectTimer !== null) return; // single connection
    this.connect();
  }

  /** Explicit restart after a terminal error (e.g. the owner entered a new key). */
  restart(): void {
    this.stop();
    this.st = "DISCONNECTED";
    this.attempt = 0;
    this.lastError = null;
    this.start();
  }

  stop(): void {
    this.wanted = false;
    this.clearTimers();
    if (this.reconnectTimer !== null) this.clock.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const s = this.sock;
    this.sock = null;
    if (s) {
      s.onclose = null;
      s.onmessage = null;
      try {
        s.close(1000, "stop");
      } catch {
        /* already closed */
      }
    }
    this.health.disconnected(this.clock.mono());
    if (this.st !== "STOPPED_TERMINAL" && this.st !== "NOT_CONFIGURED") this.st = "DISCONNECTED";
  }

  status(): ProviderStatus {
    const q = this.st === "LIVE" ? this.health.quality(this.clock.mono()) : { quality: this.st === "MARKET_CLOSED" ? ("STALE" as const) : ("DOWN" as const), reasonsFa: [] };
    return {
      sourceId: this.sourceId,
      displayName: this.displayName,
      symbol: this.symbol,
      state: this.st,
      quality: q.quality,
      lastEvent: this.lastEvent,
      lastMessageAtUtcMs: this.lastMessageAt,
      lastError: this.lastError,
      reconnects: this.reconnects,
      qualityReasonsFa: q.reasonsFa,
      health: this.health.summary(this.clock.mono()),
    };
  }

  private clearTimers(): void {
    if (this.watchdog !== null) this.clock.clearTimeout(this.watchdog);
    if (this.pinger !== null) this.clock.clearTimeout(this.pinger);
    this.watchdog = null;
    this.pinger = null;
  }

  private armWatchdog(): void {
    if (this.watchdog !== null) this.clock.clearTimeout(this.watchdog);
    const ms = this.opts.heartbeatTimeoutMs ?? 45_000;
    this.watchdog = this.clock.setTimeout(() => {
      this.watchdog = null;
      this.lastError = `no frame for ${ms} ms (heartbeat timeout)`;
      this.opts.log?.("HEARTBEAT_TIMEOUT", this.lastError);
      this.dropAndReconnect();
    }, ms);
  }

  private armPinger(): void {
    const ms = this.opts.pingEveryMs ?? 20_000;
    const f = this.pingFrame();
    if (!f || ms <= 0) return;
    this.pinger = this.clock.setTimeout(() => {
      this.pinger = null;
      try {
        this.sock?.send(f);
      } catch {
        /* close handler will reconnect */
      }
      this.armPinger();
    }, ms);
  }

  private connect(): void {
    this.st = this.attempt === 0 && this.reconnects === 0 ? "CONNECTING" : "RECONNECTING";
    let s: WsLike;
    try {
      s = this.opts.ws(this.url);
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.scheduleReconnect();
      return;
    }
    this.socketsCreated++;
    this.sock = s;
    this.validator.reset();
    s.onopen = () => {
      if (this.sock !== s) return;
      this.st = "AUTHENTICATING";
      this.openedAtMono = this.clock.mono();
      this.health.connected(this.clock.mono());
      for (const f of this.onOpenFrames()) s.send(f);
      this.armWatchdog();
      this.armPinger();
    };
    s.onmessage = (ev) => {
      if (this.sock !== s) return;
      const receivedAt = this.clock.now();
      const mono = this.clock.mono();
      this.lastMessageAt = receivedAt;
      this.health.message(receivedAt);
      this.armWatchdog();
      const text = typeof ev.data === "string" ? ev.data : String(ev.data);
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        let frame: unknown;
        try {
          frame = JSON.parse(line);
        } catch {
          continue;
        }
        for (const r of this.onFrame(frame)) this.handle(r, receivedAt, mono, s);
      }
    };
    s.onerror = () => {
      this.lastError = this.lastError ?? "socket error";
    };
    s.onclose = (ev) => {
      if (this.sock !== s) return;
      this.sock = null;
      this.clearTimers();
      this.health.disconnected(this.clock.mono());
      const healthy = this.openedAtMono !== null && this.clock.mono() - this.openedAtMono >= (this.opts.healthySessionMs ?? 60_000);
      this.openedAtMono = null;
      if (healthy) this.attempt = 0;
      if (this.terminalCloseCodes.includes(ev.code)) {
        this.st = "STOPPED_TERMINAL";
        this.lastError = `closed ${ev.code} ${ev.reason || ""}`.trim();
        this.opts.log?.("TERMINAL_CLOSE", this.lastError);
        return;
      }
      if (this.st === "STOPPED_TERMINAL") return;
      this.lastError = `closed ${ev.code}`;
      this.st = "DISCONNECTED";
      if (this.wanted) this.scheduleReconnect();
    };
  }

  private handle(r: FrameResult, receivedAt: number, mono: number, s: WsLike): void {
    switch (r.kind) {
      case "send":
        for (const f of r.frames) s.send(f);
        return;
      case "state": {
        const wasLive = this.st === "LIVE";
        this.st = r.state;
        if (r.state === "LIVE" && !wasLive) void this.takeSnapshot();
        return;
      }
      case "terminal":
        this.st = "STOPPED_TERMINAL";
        this.lastError = r.error;
        this.opts.log?.("TERMINAL_ERROR", r.error);
        this.wanted = false;
        try {
          s.close(1000, "terminal");
        } catch {
          /* ignore */
        }
        return;
      case "quotes":
        for (const q of r.quotes) this.ingest(q, receivedAt, mono);
        return;
      case "ignore":
        return;
    }
  }

  /** Validates, records health and emits one event (also used for snapshots). */
  protected ingest(q: RawQuote, receivedAt: number, mono: number): void {
    const v = this.validator.check(q, receivedAt, mono);
    this.health.record(q, v, receivedAt, mono);
    if (!v.accept) return;
    const quality = this.st === "LIVE" ? this.health.quality(mono).quality : "DOWN";
    const e: PriceEvent = {
      sourceId: this.sourceId,
      symbol: q.symbol,
      price: q.price,
      bid: q.bid,
      ask: q.ask,
      sourceTimestampUtcMs: q.sourceTimestampUtcMs,
      publishedAtUtcMs: q.publishedAtUtcMs,
      receivedAtUtcMs: receivedAt,
      receivedMonotonicMs: mono,
      sequence: ++this.seq,
      isStale: v.isStale,
      connectionState: this.st,
      sourceQuality: quality,
      flags: v.flags,
    };
    this.lastEvent = e;
    for (const l of this.listeners) l(e);
  }

  private async takeSnapshot(): Promise<void> {
    const req = this.snapshotRequest();
    if (!req || !this.opts.snapshotFetch) return;
    try {
      const r = await this.opts.snapshotFetch(req.url, req.headers);
      if (r.status < 200 || r.status >= 300) {
        this.opts.log?.("SNAPSHOT_HTTP", `snapshot HTTP ${r.status}`);
        return;
      }
      const q = this.parseSnapshot(r.json);
      if (q) this.ingest({ ...q, snapshot: true }, this.clock.now(), this.clock.mono());
    } catch (e) {
      this.opts.log?.("SNAPSHOT_ERROR", e instanceof Error ? e.message : String(e));
    }
  }

  private dropAndReconnect(): void {
    const s = this.sock;
    this.sock = null;
    this.clearTimers();
    this.health.disconnected(this.clock.mono());
    if (s) {
      s.onclose = null;
      s.onmessage = null;
      try {
        s.close(4000, "heartbeat timeout");
      } catch {
        /* ignore */
      }
    }
    this.st = "DISCONNECTED";
    if (this.wanted) this.scheduleReconnect();
  }

  /** Exponential backoff with jitter: base·2^attempt, capped, ×(0.5…1.0). */
  backoffMs(attempt: number): number {
    const max = this.opts.backoffMaxMs ?? 60_000;
    const raw = Math.min(max, this.backoffBaseMs * 2 ** attempt);
    const r = (this.opts.random ?? Math.random)();
    return Math.round(raw * (0.5 + 0.5 * r));
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || !this.wanted) return;
    const wait = this.backoffMs(this.attempt);
    this.attempt++;
    this.st = "RECONNECTING";
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.wanted || this.sock) return;
      this.reconnects++;
      this.connect();
    }, wait);
  }
}
