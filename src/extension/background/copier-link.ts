/**
 * TRADE COPIER link in the MV3 service worker (1.3.0-dev): the browser's ONLY connection to the local
 * relay (ws://127.0.0.1:<port>, from a validated pairing code). It signs what the page reports, verifies
 * what arrives, and routes it to the ONE copier tab of this browser. It never touches a page itself.
 *
 *  LEADER browser:   leader page ──COPIER_LEADER_EVENT──▶ link ──signed envelope──▶ relay ──▶ follower
 *                    follower ACK/HALT ──▶ relay ──▶ link (status, latency, badge)
 *  FOLLOWER browser: relay ──▶ link: verify (MAC, session, role, seq, age ≤ 5 s) ──COPIER_DELIVER──▶ page
 *                    page ──COPIER_FOLLOWER_REPORT──▶ link ──signed ACK/HALT──▶ relay ──▶ leader
 *
 * Fail-closed: a rejected envelope, a second follower tab, a lost relay while an event is in flight or a
 * leader event the relay could not deliver (NO_PEER) all set a HALT that the popups show loudly (badge
 * «STOP»). Nothing is queued for later: a late copy is worse than none.
 */
import { COPIER_PROTOCOL, signEnvelope, verifyEnvelope, type CopierBody, type CopierRole, type Envelope } from "../../core/copier/protocol";
import { checkRelayProof, clientProof, newNonce, parseFrame, parsePairing, relayUrl, type Pairing } from "../../core/copier/pairing";
import { OFF_LINK, sessionFromSecret, type CopierConfig, type CopierMsg, type HaltInfo, type LinkStatus } from "../../core/copier/state";
import type { LatencyRecord } from "../../core/copier/latency";
import type { WsFactory, WsLike } from "../../core/market-data/providers/provider-interface";

export interface CopierLinkDeps {
  readonly ws: WsFactory;
  /** Hi-res wall ms (performance.timeOrigin + performance.now()). */
  readonly now: () => number;
  readonly getConfig: () => Promise<CopierConfig>;
  readonly writeLink: (s: LinkStatus) => Promise<void>;
  readonly appendLatency: (r: LatencyRecord) => Promise<void>;
  readonly sendToTab: (tabId: number, msg: CopierMsg) => Promise<void>;
  readonly setBadge: (text: string, color: string) => void;
  readonly setTimer: (fn: () => void, ms: number) => unknown;
  readonly clearTimer: (h: unknown) => void;
}

const TAB_TTL_MS = 40_000;

export class CopierLink {
  private cfg: CopierConfig | null = null;
  private pairing: Pairing | null = null;
  private session: string | null = null;
  private sock: WsLike | null = null;
  private authed = false;
  private nonce: string | null = null;
  private cnonce: string | null = null;
  private lastSeqIn = 0;
  private lastSeqOut = 0;
  private backoffMs = 1_000;
  private reconnect: unknown = null;
  private pinger: unknown = null;
  private readonly tabs = new Map<number, { role: string; seen: number }>();
  private frames: Promise<void> = Promise.resolve();
  status: LinkStatus = OFF_LINK;

  constructor(private readonly d: CopierLinkDeps) {}

  private role(): CopierRole | null {
    return this.cfg && this.cfg.role !== "OFF" ? this.cfg.role : null;
  }

  private async put(patch: Partial<LinkStatus>): Promise<void> {
    this.status = { ...this.status, ...patch, updatedAtMs: this.d.now() };
    const h = this.status.halt;
    this.d.setBadge(h ? "STOP" : this.status.state === "AUTHED" ? (this.status.peer ? "ON" : "…") : "", h ? "#d32f2f" : "#2e7d32");
    await this.d.writeLink(this.status).catch(() => undefined);
  }

  /** (Re)reads the popup config; connects, reconnects or disconnects accordingly. */
  async reload(): Promise<void> {
    const cfg = await this.d.getConfig();
    const prevCode = this.cfg?.pairingCode ?? null;
    const prevRole = this.cfg?.role ?? "OFF";
    this.cfg = cfg;
    if (cfg.role === "OFF") {
      this.disconnect();
      this.pairing = null;
      await this.put({ ...OFF_LINK, halt: this.status.halt });
      return;
    }
    const p = cfg.pairingCode ? parsePairing(cfg.pairingCode) : null;
    if (!p) {
      this.disconnect();
      await this.put({ role: cfg.role, state: "BAD_CODE", peer: false, lastErrorFa: "کد جفت‌سازی وارد نشده یا معتبر نیست (قالب DGC1-پورت-رمز)" });
      return;
    }
    if (prevCode !== cfg.pairingCode || prevRole !== cfg.role || !this.sock) {
      this.disconnect();
      this.pairing = p;
      this.session = await sessionFromSecret(p.secret);
      this.lastSeqIn = 0;
      this.backoffMs = 1_000;
      this.connect();
    }
  }

  /** Owner reset from the popup: clears the link-level halt (the follower page keeps its own until ARM). */
  async clearHalt(): Promise<void> {
    await this.put({ halt: null, lastErrorFa: null });
  }

  private disconnect(): void {
    if (this.reconnect !== null) this.d.clearTimer(this.reconnect);
    if (this.pinger !== null) this.d.clearTimer(this.pinger);
    this.reconnect = null;
    this.pinger = null;
    const s = this.sock;
    this.sock = null;
    this.authed = false;
    if (s) {
      s.onclose = null;
      s.onmessage = null;
      try {
        s.close(1000, "reconfigure");
      } catch {
        /* already closed */
      }
    }
  }

  private connect(): void {
    if (!this.pairing || !this.role()) return;
    void this.put({ role: this.cfg?.role ?? "OFF", state: "CONNECTING", peer: false });
    let s: WsLike;
    try {
      s = this.d.ws(relayUrl(this.pairing));
    } catch (e) {
      void this.put({ state: "ERROR", lastErrorFa: `اتصال به رله ممکن نشد: ${e instanceof Error ? e.message : String(e)}` });
      this.scheduleReconnect();
      return;
    }
    this.sock = s;
    // Frames are handled strictly in arrival order (auth proofs are async; a «peer» frame must not overtake «ok»).
    s.onmessage = (ev) => {
      this.frames = this.frames.then(() => this.onFrame(ev.data)).catch(() => undefined);
    };
    s.onclose = () => {
      if (this.sock !== s) return;
      this.sock = null;
      this.authed = false;
      void this.put({ state: "ERROR", peer: false, lastErrorFa: "اتصال به رلهٔ محلی قطع است (پنجرهٔ رله باز است؟)" });
      this.scheduleReconnect();
    };
    s.onerror = () => undefined;
  }

  private scheduleReconnect(): void {
    if (!this.role() || !this.pairing || this.reconnect !== null) return;
    const ms = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
    this.reconnect = this.d.setTimer(() => {
      this.reconnect = null;
      if (!this.sock) this.connect();
    }, ms);
  }

  private sendFrame(f: unknown): boolean {
    if (!this.sock || this.sock.readyState !== 1) return false;
    try {
      this.sock.send(JSON.stringify(f));
      return true;
    } catch {
      return false;
    }
  }

  private async onFrame(data: unknown): Promise<void> {
    const f = parseFrame(data);
    const role = this.role();
    if (!f || !role || !this.pairing) return;
    if (f.t === "challenge") {
      this.nonce = f.nonce;
      this.cnonce = newNonce();
      this.sendFrame({ t: "auth", role, cnonce: this.cnonce, proof: await clientProof(this.pairing.secret, role, f.nonce, this.cnonce) });
      return;
    }
    if (f.t === "ok") {
      if (!this.nonce || !this.cnonce || !(await checkRelayProof(this.pairing.secret, role, this.nonce, this.cnonce, f.proof))) {
        await this.put({ state: "ERROR", lastErrorFa: "رله رمز جفت‌سازی را ثابت نکرد — اتصال رد شد" });
        this.disconnect();
        return;
      }
      this.authed = true;
      this.backoffMs = 1_000;
      await this.put({ state: "AUTHED", peer: f.peer, lastErrorFa: null });
      this.startPing();
      return;
    }
    if (!this.authed) return;
    if (f.t === "peer") {
      await this.put({ peer: f.connected, lastEventFa: f.connected ? "مرورگر دیگر وصل شد" : "مرورگر دیگر قطع شد" });
      return;
    }
    if (f.t === "pong") {
      await this.put({ rttMs: Math.round((this.d.now() - f.ms) * 100) / 100 });
      return;
    }
    if (f.t === "error") {
      // A BASELINE nobody received is harmless (the follower starts flat anyway); a lost OPEN/CLOSE/MODIFY/HALT is not.
      if (f.code === "NO_PEER" && role === "LEADER" && f.kind !== "BASELINE") await this.halt("NOT_DELIVERED", "رویداد حساب اصلی به حساب دوم نرسید (مرورگر دوم به رله وصل نیست) — کپی ناهماهنگ شد؛ حساب دوم را دستی بررسی کنید", "LEADER");
      else await this.put({ lastErrorFa: `رله: ${f.code}` });
      return;
    }
    if (f.t === "msg") await this.onEnvelope(f.env, f.relayInMs ?? null, f.relayOutMs ?? null);
  }

  private startPing(): void {
    if (this.pinger !== null) this.d.clearTimer(this.pinger);
    const tick = () => {
      this.pinger = this.d.setTimer(tick, 15_000);
      this.sendFrame({ t: "ping", ms: this.d.now() });
    };
    tick();
  }

  private async onEnvelope(raw: unknown, relayInMs: number | null, relayOutMs: number | null): Promise<void> {
    const role = this.role();
    if (!role || !this.pairing || !this.session) return;
    const recvMs = this.d.now();
    const from: CopierRole = role === "LEADER" ? "FOLLOWER" : "LEADER";
    // ACKs are produced after the follower's confirmation (up to ~10 s), so they get a wider age window.
    const v = await verifyEnvelope(this.pairing.secret, raw, { session: this.session, from, lastSeq: this.lastSeqIn, nowMs: recvMs, maxAgeMs: role === "LEADER" ? 30_000 : 5_000 });
    if (!v.ok) {
      await this.halt(`LINK_${v.code}`, `پیام دریافتی رد شد (${v.code}: ${v.detail}) — هیچ اقدامی انجام نشد`, role);
      return;
    }
    this.lastSeqIn = v.env.seq;
    if (role === "FOLLOWER") {
      const tab = this.copierTab("FOLLOWER");
      if (tab === null) {
        await this.halt("FOLLOWER_TAB", `باید دقیقاً یک زبانهٔ دموی مظنه در مرورگر دوم باز باشد (اکنون ${this.liveTabs("FOLLOWER").length})`, "FOLLOWER");
        return;
      }
      await this.d.sendToTab(tab, { type: "COPIER_DELIVER", env: v.env, relayInMs, relayOutMs, recvMs }).catch(async () => {
        await this.halt("FOLLOWER_TAB_UNREACHABLE", "زبانهٔ حساب دوم پاسخ نداد — کپی متوقف شد", "FOLLOWER");
      });
      await this.put({ lastEventFa: `دریافت ${v.env.body.kind} (${v.env.eventId})` });
      return;
    }
    // LEADER: answers from the follower.
    const b = v.env.body;
    if (b.kind === "ACK") {
      if (b.actionKind === "OPEN" || b.actionKind === "CLOSE") await this.d.appendLatency({ leaderEventId: b.leaderEventId, kind: b.actionKind, result: b.result, timing: b.timing, label: b.label }).catch(() => undefined);
      await this.put({ lastEventFa: `حساب دوم: ${b.result} — ${b.detailFa}` });
    } else if (b.kind === "HALT") await this.halt(b.code, `حساب دوم متوقف شد: ${b.reasonFa}`, "FOLLOWER");
  }

  private liveTabs(role: string): number[] {
    const now = this.d.now();
    return [...this.tabs.entries()].filter(([, t]) => t.role === role && now - t.seen <= TAB_TTL_MS).map(([id]) => id);
  }

  private copierTab(role: string): number | null {
    const t = this.liveTabs(role);
    return t.length === 1 ? (t[0] as number) : null;
  }

  private async halt(code: string, reasonFa: string, origin: CopierRole): Promise<void> {
    const h: HaltInfo = this.status.halt ?? { code, reasonFa, atMs: this.d.now(), origin };
    await this.put({ halt: h, lastErrorFa: reasonFa });
    const role = this.role();
    if (role === "FOLLOWER") {
      for (const tab of this.liveTabs("FOLLOWER")) await this.d.sendToTab(tab, { type: "COPIER_LOCAL_HALT", code, reasonFa }).catch(() => undefined);
      if (origin === "FOLLOWER") await this.send({ kind: "HALT", code, reasonFa }, this.d.now(), `F-halt-${Math.floor(this.d.now())}`);
    }
  }

  private outbox: Promise<unknown> = Promise.resolve();

  /** Sends are serialized: seq order on the wire = call order (the receiver rejects a lower seq as a replay). */
  private send(body: CopierBody, detectedMs: number, eventId: string): Promise<boolean> {
    const p = this.outbox.then(() => this.sendNow(body, detectedMs, eventId));
    this.outbox = p.catch(() => undefined);
    return p;
  }

  private async sendNow(body: CopierBody, detectedMs: number, eventId: string): Promise<boolean> {
    const role = this.role();
    if (!role || !this.pairing || !this.session || !this.authed) return false;
    const seq = Math.max(this.lastSeqOut + 1, Math.floor(this.d.now() * 1000));
    this.lastSeqOut = seq;
    const env: Envelope = await signEnvelope(this.pairing.secret, { proto: COPIER_PROTOCOL, session: this.session, from: role, seq, eventId, detectedMs, sentMs: this.d.now(), body });
    return this.sendFrame({ t: "msg", env });
  }

  /** Messages from this browser's pages. */
  async onPageMessage(msg: CopierMsg, tabId: number | undefined): Promise<{ ok: boolean; error?: string }> {
    const role = this.role();
    if (msg.type === "COPIER_HELLO") {
      if (tabId !== undefined) this.tabs.set(tabId, { role: msg.role, seen: this.d.now() });
      if (role) await this.put({ pageTabs: this.liveTabs(role).length });
      return { ok: true };
    }
    if (msg.type === "COPIER_LEADER_EVENT") {
      if (role !== "LEADER") return { ok: false, error: "not leader" };
      if (tabId !== undefined && this.liveTabs("LEADER").length > 1) {
        await this.halt("LEADER_TABS", "بیش از یک زبانهٔ دموی مظنه در مرورگر اصلی باز است — رویدادها کپی نمی‌شوند", "LEADER");
        return { ok: false, error: "two leader tabs" };
      }
      if (msg.body.kind === "HALT") await this.halt(msg.body.code, msg.body.reasonFa, "LEADER");
      const sent = await this.send(msg.body, msg.detectedMs, msg.eventId);
      if (!sent && msg.body.kind !== "BASELINE") await this.halt("RELAY_DOWN", `رویداد ${msg.body.kind} حساب اصلی ارسال نشد (اتصال رله برقرار نیست) — حساب دوم را دستی بررسی کنید`, "LEADER");
      else await this.put({ lastEventFa: `ارسال ${msg.body.kind} (${msg.eventId})` });
      return { ok: sent };
    }
    if (msg.type === "COPIER_FOLLOWER_REPORT") {
      if (role !== "FOLLOWER") return { ok: false, error: "not follower" };
      if (msg.body.kind === "HALT") {
        await this.put({ halt: this.status.halt ?? { code: msg.body.code, reasonFa: msg.body.reasonFa, atMs: this.d.now(), origin: "FOLLOWER" }, lastErrorFa: msg.body.reasonFa });
      }
      // (the follower page stores its own latency records; the link records them only on the leader side)
      const sent = await this.send(msg.body, this.d.now(), msg.eventId);
      return { ok: sent };
    }
    return { ok: false, error: "unsupported" };
  }
}
