/**
 * TRADE COPIER page controller (1.3.0-dev) — runs inside the content script on the DEMO mazaneh page.
 *
 * LEADER page: OBSERVE ONLY. A MutationObserver re-reads the «معاملات باز» table, «پرتفوی مسدود», the
 * «ثبت سفارش» tab and «نوع پرتفو» on every DOM change; LeaderTracker turns that into BASELINE / OPEN / CLOSE /
 * MODIFY / HALT events which go to the service worker (signed there, sent through the local relay).
 * This controller holds no reference that can click on the leader page; the actuator is used only in the
 * FOLLOWER role.
 *
 * FOLLOWER page: verified leader events arrive from the service worker and are handled ONE AT A TIME, in
 * order. OPEN → copy record persisted as OPENING (before the click: a reload mid-action halts instead of
 * guessing) → DomPageActuator.requestCopyOpen (types units, fills TP/SL, verifies, ONE click) → confirmed
 * ONLY when «پرتفوی مسدود» rises AND a new row with the same side/units/TP/SL appears. CLOSE → the copy's
 * own row (side + units + entry price) → requestCopyClose (ONE click) → confirmed ONLY when the row is gone
 * AND «پرتفوی مسدود» fell (to 0 when it was the last copy). Anything else ⇒ HALT (persisted), loud alert in
 * both popups, no further click until the owner resets and pre-flight passes again. No automatic retry.
 */
import { LeaderTracker, type LeaderEvent, type LeaderSnapshot } from "../../core/copier/leader-tracker";
import { decide, EMPTY_FOLLOWER, halted, isFollowerDoc, liveCopies, preflight, withCopy, type FollowerDoc } from "../../core/copier/follower-policy";
import { ARM_ACK, COPIER_KEYS, DEFAULT_COPIER_CONFIG, isCopierCommand, isCopierConfig, type CopierConfig, type CopierMsg, type CycleRecord } from "../../core/copier/state";
import type { CopierBody, Envelope, LatencyTiming, TradeFacts } from "../../core/copier/protocol";
import type { LatencyRecord } from "../../core/copier/latency";
import { readOpenTradeRows, type OpenTradeRowRead } from "./open-trades";
import { readLabelledFields, readOrderCard, readPortfolioType } from "./observed-page";
import type { CopyActuationResult, CopyCloseRequest, CopyOpenRequest } from "./dom-actuator";
import type { TypedStore } from "../../storage/kv";
import { hasFixtureMarker } from "./fixture-marker";

export interface CopierActuator {
  copierReadiness(): string[];
  requestCopyOpen(req: CopyOpenRequest, hiResNow: () => number): Promise<CopyActuationResult>;
  requestCopyClose(req: CopyCloseRequest, hiResNow: () => number): Promise<CopyActuationResult>;
}

export interface CopierDeps {
  readonly doc: Document;
  readonly win: Window;
  readonly kv: TypedStore;
  readonly send: (m: CopierMsg) => Promise<unknown>;
  readonly actuator: CopierActuator;
  readonly strategyIdle: () => boolean;
  /** Hi-res wall ms. */
  readonly now: () => number;
  /** Tests may force the label; default = the page carries the local FIXTURE marker. */
  readonly fixture?: boolean;
  readonly log: (level: "info" | "warn" | "error", code: string, text: string) => void;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (h: unknown) => void;
  readonly confirmTimeoutMs?: number;
  readonly pollMs?: number;
  /** Max age (leader detect → follower action start) of an OPEN/CLOSE; default 5 s. */
  readonly maxActionAgeMs?: number;
}

type Queued = { env: Envelope; relayInMs: number | null; relayOutMs: number | null; recvMs: number };

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class CopierController {
  config: CopierConfig = DEFAULT_COPIER_CONFIG;
  follower: FollowerDoc = EMPTY_FOLLOWER;
  preflightFa: string[] = [];
  private tracker: LeaderTracker | null = null;
  private observer: MutationObserver | null = null;
  private hello: unknown = null;
  private queue: Queued[] = [];
  private draining = false;
  private lastCommandAt = 0;
  private leaderSeq = 0;
  private leaderOut: Promise<void> = Promise.resolve();

  constructor(private readonly d: CopierDeps) {}

  private get label(): "FIXTURE" | "DEMO" {
    return (this.d.fixture ?? hasFixtureMarker(this.d.doc)) ? "FIXTURE" : "DEMO";
  }

  async init(): Promise<void> {
    const f = await this.d.kv.read(COPIER_KEYS.follower, isFollowerDoc);
    if (f) this.follower = f;
    // A copy left OPENING/CLOSING by a reload has an unknown outcome ⇒ halt, never resume blindly.
    const pending = this.follower.copies.filter((c) => c.state === "OPENING" || c.state === "CLOSING");
    if (pending.length && this.follower.status !== "HALTED") await this.halt("RELOAD_MID_ACTION", `صفحه هنگام اقدام روی ${pending.map((c) => c.leaderTradeId).join("، ")} بارگذاری مجدد شد — نتیجه نامعلوم است؛ حساب دوم را دستی بررسی کنید`, false);
    const cmd = await this.d.kv.read(COPIER_KEYS.command, isCopierCommand);
    this.lastCommandAt = cmd?.atMs ?? 0;
    await this.applyConfig((await this.d.kv.read(COPIER_KEYS.config, isCopierConfig)) ?? DEFAULT_COPIER_CONFIG);
  }

  /** Popup changed the config (wired to chrome.storage.onChanged by main.ts). */
  async applyConfig(c: CopierConfig): Promise<void> {
    const prev = this.config.role;
    this.config = c;
    if (prev !== c.role) {
      this.stopLeader();
      if (c.role === "LEADER") this.startLeader();
      if (c.role === "FOLLOWER" && this.follower.status === "OFF") await this.saveFollower({ ...this.follower, status: "NEEDS_PREFLIGHT" });
      if (c.role !== "FOLLOWER" && this.follower.status !== "HALTED" && this.follower.status !== "OFF" && liveCopies(this.follower).length === 0) await this.saveFollower({ ...this.follower, status: "OFF" });
    }
    this.sayHello();
  }

  private sayHello(): void {
    if (this.hello !== null) (this.d.clearTimer ?? clearTimeout)(this.hello as ReturnType<typeof setTimeout>);
    this.hello = null;
    void this.d.send({ type: "COPIER_HELLO", role: this.config.role }).catch(() => undefined);
    if (this.config.role === "OFF") return;
    this.hello = (this.d.setTimer ?? setTimeout)(() => this.sayHello(), 15_000);
  }

  // ───────────────────────────── LEADER (observe only) ─────────────────────────────

  snapshot(): LeaderSnapshot {
    const t = readOpenTradeRows(this.d.doc);
    const b = readLabelledFields(this.d.doc).blockedAmount;
    return {
      atMs: this.d.now(),
      readable: t.readable,
      problemFa: t.problemFa,
      rows: t.rows,
      blocked: b.status === "OK" ? b.value : null,
      orderTab: readOrderCard(this.d.doc).tab,
      portfolioType: readPortfolioType(this.d.doc),
    };
  }

  private startLeader(): void {
    const rand = Math.floor(this.d.now() % 1e6).toString(36);
    this.tracker = new LeaderTracker(`L${rand}`);
    const MO = (this.d.win as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver;
    this.observer = new MO(() => this.observeLeader());
    this.observer.observe(this.d.doc.body ?? this.d.doc.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden", "aria-selected", "class", "style"] });
    this.observeLeader();
  }

  private stopLeader(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.tracker = null;
  }

  /** One leader observation pass (also called directly by tests). */
  observeLeader(): LeaderEvent[] {
    if (!this.tracker || this.config.role !== "LEADER") return [];
    const evs = this.tracker.update(this.snapshot());
    for (const e of evs) this.leaderOut = this.leaderOut.then(() => this.emitLeader(e)).catch(() => undefined);
    return evs;
  }

  private async emitLeader(e: LeaderEvent): Promise<void> {
    this.leaderSeq += 1;
    const eventId = e.kind === "OPEN" || e.kind === "CLOSE" || e.kind === "MODIFY" ? `${e.trade.id}.${e.kind}` : `${e.kind}.${this.leaderSeq}.${Math.floor(e.atMs)}`;
    let body: CopierBody;
    if (e.kind === "BASELINE") body = { kind: "BASELINE", leaderOpenAtStart: e.leaderOpenAtStart };
    else if (e.kind === "HALT") body = { kind: "HALT", code: e.code, reasonFa: e.reasonFa };
    else if (e.kind === "OPEN") body = { kind: "OPEN", leaderTradeId: e.trade.id, facts: facts(e.trade.row), leaderOrderTab: e.orderTab, leaderPortfolioType: e.portfolioType, blockedIncreased: e.blockedIncreased };
    else if (e.kind === "CLOSE") body = { kind: "CLOSE", leaderTradeId: e.trade.id, facts: facts(e.trade.row), blockedDecreased: e.blockedDecreased };
    else body = { kind: "MODIFY", leaderTradeId: e.trade.id, facts: facts(e.trade.row), before: e.before };
    this.d.log(e.kind === "HALT" ? "error" : "info", `COPIER_LEADER_${e.kind}`, `کپی (حساب اصلی): ${e.kind}${"trade" in e ? ` ${e.trade.row.side === "BUY" ? "خرید" : "فروش"} حجم ${e.trade.row.volume}` : ""}`);
    await this.d.send({ type: "COPIER_LEADER_EVENT", eventId, detectedMs: e.atMs, body }).catch(() => undefined);
  }

  // ───────────────────────────── FOLLOWER ─────────────────────────────

  private async saveFollower(doc: FollowerDoc): Promise<void> {
    this.follower = doc;
    await this.d.kv.write(COPIER_KEYS.follower, doc).catch(() => undefined);
  }

  private async halt(code: string, reasonFa: string, report = true): Promise<void> {
    const live = liveCopies(this.follower);
    const full = live.length ? `${reasonFa} — کپی‌های باز در حساب دوم: ${live.map((c) => `${c.facts.side === "BUY" ? "خرید" : "فروش"} ${c.facts.volume}`).join("، ")} (دستی مدیریت کنید)` : reasonFa;
    await this.saveFollower(halted(this.follower, code, full, this.d.now()));
    this.d.log("error", "COPIER_HALT", `کپی متوقف شد: ${full}`);
    if (report) await this.d.send({ type: "COPIER_FOLLOWER_REPORT", eventId: `F-halt-${Math.floor(this.d.now())}`, body: { kind: "HALT", code, reasonFa: full.slice(0, 590) } }).catch(() => undefined);
  }

  /** Popup command (storage) — ARM runs pre-flight; RESET clears a halt and goes back to pre-flight. */
  async onCommand(raw: unknown): Promise<void> {
    if (!isCopierCommand(raw) || raw.atMs <= this.lastCommandAt || this.config.role !== "FOLLOWER") return;
    this.lastCommandAt = raw.atMs;
    if (raw.cmd === "RESET") {
      await this.saveFollower({ ...this.follower, status: "NEEDS_PREFLIGHT", halt: null, armedAtMs: null });
      this.d.log("warn", "COPIER_RESET", "کپی: مالک بازنشانی کرد؛ پیش از ادامه، بررسی پیش‌پرواز لازم است.");
      return;
    }
    if (this.follower.status === "HALTED") return;
    if (raw.ack !== ARM_ACK) {
      this.preflightFa = [`برای فعال‌سازی عبارت «${ARM_ACK}» را تایپ کنید`];
      await this.saveFollower({ ...this.follower, preflightFa: this.preflightFa });
      return;
    }
    this.preflightFa = this.runPreflight();
    if (this.preflightFa.length) {
      await this.saveFollower({ ...this.follower, status: "NEEDS_PREFLIGHT", preflightFa: this.preflightFa });
      this.d.log("warn", "COPIER_PREFLIGHT", `کپی فعال نشد: ${this.preflightFa.join("؛ ")}`);
      return;
    }
    await this.saveFollower({ ...this.follower, status: "READY", copies: [], halt: null, armedAtMs: this.d.now(), preflightFa: [] });
    this.d.log("info", "COPIER_ARMED", "کپی (حساب دوم) آماده است؛ فقط معاملاتی که از این لحظه در حساب اصلی باز شوند کپی می‌شوند.");
  }

  runPreflight(): string[] {
    const t = readOpenTradeRows(this.d.doc);
    const b = readLabelledFields(this.d.doc).blockedAmount;
    return preflight({
      followerOpenRows: t.readable ? t.rows.length : null,
      followerBlocked: b.status === "OK" ? b.value : null,
      orderTab: readOrderCard(this.d.doc).tab,
      portfolioType: readPortfolioType(this.d.doc),
      strategyIdle: this.d.strategyIdle(),
      readinessFa: this.d.actuator.copierReadiness(),
    });
  }

  /** Messages from the service worker. */
  async onMessage(m: CopierMsg): Promise<void> {
    if (m.type === "COPIER_LOCAL_HALT") {
      if (this.follower.status !== "HALTED") await this.halt(m.code, m.reasonFa, false);
      return;
    }
    if (m.type !== "COPIER_DELIVER" || this.config.role !== "FOLLOWER") return;
    this.queue.push({ env: m.env, relayInMs: m.relayInMs, relayOutMs: m.relayOutMs, recvMs: m.recvMs });
    await this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) await this.handle(this.queue.shift() as Queued);
    } finally {
      this.draining = false;
    }
  }

  private timing(q: Queued, clickMs: number | null, confirmMs: number | null): LatencyTiming {
    return { leaderDetectMs: q.env.detectedMs, leaderSentMs: q.env.sentMs, relayInMs: q.relayInMs, relayOutMs: q.relayOutMs, followerRecvMs: q.recvMs, followerClickMs: clickMs, followerConfirmMs: confirmMs };
  }

  private async ack(q: Queued, result: "CONFIRMED" | "FAILED" | "SKIPPED" | "HALTED", detailFa: string, actionKind: "OPEN" | "CLOSE" | "OTHER", clickMs: number | null = null, confirmMs: number | null = null): Promise<void> {
    const timing = this.timing(q, clickMs, confirmMs);
    if (actionKind !== "OTHER") {
      const rec: LatencyRecord = { leaderEventId: q.env.eventId, kind: actionKind, result, timing, label: this.label };
      const list = (await this.d.kv.read(COPIER_KEYS.latency, (x: unknown): x is LatencyRecord[] => Array.isArray(x))) ?? [];
      await this.d.kv.write(COPIER_KEYS.latency, [...list, rec].slice(-200)).catch(() => undefined);
    }
    await this.d.send({ type: "COPIER_FOLLOWER_REPORT", eventId: `ACK.${q.env.eventId}`.slice(0, 80), body: { kind: "ACK", leaderEventId: q.env.eventId, result, detailFa: detailFa.slice(0, 590), timing, actionKind, label: this.label } }).catch(() => undefined);
  }

  private blocked(): number | null {
    const b = readLabelledFields(this.d.doc).blockedAmount;
    return b.status === "OK" ? b.value : null;
  }

  private async waitFor<T>(probe: () => T | null): Promise<{ value: T; atMs: number } | null> {
    const end = this.d.now() + (this.d.confirmTimeoutMs ?? 10_000);
    for (;;) {
      const v = probe();
      if (v !== null) return { value: v, atMs: this.d.now() };
      if (this.d.now() > end) return null;
      await sleep(this.d.pollMs ?? 25);
    }
  }

  private async handle(q: Queued): Promise<void> {
    const body = q.env.body;
    const dec = decide(this.follower, body);
    const kindOf = body.kind === "OPEN" ? "OPEN" : body.kind === "CLOSE" ? "CLOSE" : "OTHER";
    if (dec.action === "IGNORE") return void (await this.ack(q, "HALTED", dec.whyFa, kindOf));
    if (dec.action === "SKIP") return void (await this.ack(q, "SKIPPED", dec.whyFa, kindOf));
    if (dec.action === "HALT") {
      await this.halt(dec.code, dec.reasonFa);
      return void (await this.ack(q, "HALTED", dec.reasonFa, kindOf));
    }
    // An action that waited in the queue behind a slow one is re-checked for age right before it runs.
    const age = this.d.now() - q.env.detectedMs;
    if ((dec.action === "OPEN" || dec.action === "CLOSE") && age > (this.d.maxActionAgeMs ?? 5_000)) {
      const why = `رویداد ${body.kind} هنگام اجرا ${Math.round(age)} میلی‌ثانیه قدیمی بود — کپی دیرهنگام انجام نمی‌شود`;
      await this.halt("STALE_IN_QUEUE", why);
      return void (await this.ack(q, "HALTED", why, kindOf));
    }
    if (dec.action === "OPEN") return this.doOpen(q, dec.leaderTradeId, dec.facts);
    return this.doClose(q, dec.copy.leaderTradeId);
  }

  private async doOpen(q: Queued, id: string, f: TradeFacts): Promise<void> {
    const rows0 = readOpenTradeRows(this.d.doc);
    const blocked0 = this.blocked();
    if (!rows0.readable || blocked0 === null) {
      await this.halt("FOLLOWER_UNREADABLE", `حساب دوم پیش از کلیک خوانا نیست: ${rows0.problemFa ?? "«پرتفوی مسدود» خوانده نشد"}`);
      return this.ack(q, "FAILED", "unreadable before click", "OPEN");
    }
    await this.saveFollower(withCopy({ ...this.follower, status: "BUSY" }, id, { facts: { side: f.side, volume: f.volume, price: f.price, tp: f.tp, sl: f.sl }, state: "OPENING", openEventId: q.env.eventId }));
    const res = await this.d.actuator.requestCopyOpen({ copyId: id, side: f.side, volume: f.volume, tp: f.tp, sl: f.sl }, this.d.now);
    if (res.status !== "SENT") {
      await this.saveFollower(withCopy(this.follower, id, { state: "CLOSED" }));
      await this.halt("OPEN_NOT_SENT", `بازکردن کپی ${id} انجام نشد: ${res.detail}`);
      return this.ack(q, "FAILED", res.detail, "OPEN");
    }
    const conf = await this.waitFor(() => {
      const b = this.blocked();
      const now = readOpenTradeRows(this.d.doc);
      if (b === null || !now.readable || !(b > blocked0)) return null;
      const added = newRows(rows0.rows, now.rows);
      return added.length ? added : null;
    });
    if (!conf) {
      await this.halt("OPEN_UNCONFIRMED", `کلیک بازکردن کپی ${id} ارسال شد ولی در ${(this.d.confirmTimeoutMs ?? 10_000) / 1000} ثانیه افزایش «پرتفوی مسدود» و ردیف جدید دیده نشد — حساب دوم را دستی بررسی کنید`);
      return this.ack(q, "FAILED", "not confirmed", "OPEN", res.clickMs);
    }
    const added = conf.value;
    const mine = added.length === 1 ? (added[0] as OpenTradeRowRead) : null;
    if (!mine || mine.side !== f.side || mine.volume !== f.volume || mine.tp !== f.tp || mine.sl !== f.sl) {
      await this.saveFollower(withCopy(this.follower, id, { state: "OPEN", followerRow: mine ? { price: mine.price, timeText: mine.timeText } : null, openedAtMs: conf.atMs }));
      await this.halt("OPEN_MISMATCH", `ردیف بازشده در حساب دوم با حساب اصلی نمی‌خواند (حساب اصلی: ${f.side} ${f.volume} TP ${f.tp ?? "-"} SL ${f.sl ?? "-"}؛ حساب دوم: ${added.map((r) => `${r.side} ${r.volume} TP ${r.tp ?? "-"} SL ${r.sl ?? "-"}`).join(" | ")})`);
      return this.ack(q, "FAILED", "row mismatch", "OPEN", res.clickMs, conf.atMs);
    }
    await this.saveFollower(withCopy({ ...this.follower, status: "READY" }, id, { state: "OPEN", followerRow: { price: mine.price, timeText: mine.timeText }, openedAtMs: conf.atMs }));
    this.d.log("info", "COPIER_OPEN_CONFIRMED", `کپی ${id} در حساب دوم باز شد (تأیید با افزایش «پرتفوی مسدود»). قیمت ورود حساب دوم ${mine.price ?? "?"} — ممکن است با حساب اصلی (${f.price ?? "?"}) فرق کند.`);
    await this.ack(q, "CONFIRMED", `باز شد؛ قیمت ورود ${mine.price ?? "?"} (حساب اصلی ${f.price ?? "?"})`, "OPEN", res.clickMs, conf.atMs);
  }

  private async doClose(q: Queued, id: string): Promise<void> {
    const copy = this.follower.copies.find((c) => c.leaderTradeId === id);
    if (!copy || !copy.followerRow || copy.followerRow.price === null) {
      await this.halt("CLOSE_NO_ROW_IDENTITY", `قیمت ورود کپی ${id} در حساب دوم ثبت نشده — ردیف با اطمینان قابل شناسایی نیست`);
      return this.ack(q, "FAILED", "no row identity", "CLOSE");
    }
    const price = copy.followerRow.price;
    const rows0 = readOpenTradeRows(this.d.doc);
    const blocked0 = this.blocked();
    if (!rows0.readable || blocked0 === null) {
      await this.halt("FOLLOWER_UNREADABLE", `حساب دوم پیش از بستن خوانا نیست: ${rows0.problemFa ?? "«پرتفوی مسدود» خوانده نشد"}`);
      return this.ack(q, "FAILED", "unreadable before close", "CLOSE");
    }
    const same = (r: OpenTradeRowRead) => r.side === copy.facts.side && r.volume === copy.facts.volume && r.price === price;
    const count0 = rows0.rows.filter(same).length;
    const expected = this.follower.copies.filter((c) => c.state === "OPEN" && c.facts.side === copy.facts.side && c.facts.volume === copy.facts.volume && c.followerRow?.price === price).length;
    if (count0 < expected) {
      // The follower's own TP/SL closed it on the site already: nothing to click.
      await this.saveFollower(withCopy(this.follower, id, { state: "CLOSED_BY_SITE", closedAtMs: this.d.now() }));
      await this.recordCycle(id, q, null);
      return this.ack(q, "SKIPPED", "این کپی پیش‌تر در حساب دوم (حد سود/ضرر خودش) بسته شده بود — کلیکی لازم نبود", "CLOSE");
    }
    await this.saveFollower(withCopy({ ...this.follower, status: "BUSY" }, id, { state: "CLOSING" }));
    const res = await this.d.actuator.requestCopyClose({ copyId: `${id}:close`, side: copy.facts.side, volume: copy.facts.volume, entryPrice: price }, this.d.now);
    if (res.status !== "SENT") {
      await this.saveFollower(withCopy(this.follower, id, { state: "OPEN" }));
      await this.halt("CLOSE_NOT_SENT", `بستن کپی ${id} انجام نشد: ${res.detail}`);
      return this.ack(q, "FAILED", res.detail, "CLOSE");
    }
    const lastOne = liveCopies(this.follower).length === 1;
    const conf = await this.waitFor(() => {
      const b = this.blocked();
      const now = readOpenTradeRows(this.d.doc);
      if (b === null || !now.readable) return null;
      if (now.rows.filter(same).length >= count0 || !(b < blocked0)) return null;
      return { b };
    });
    if (!conf) {
      await this.halt("CLOSE_UNCONFIRMED", `کلیک بستن کپی ${id} ارسال شد ولی کاهش «پرتفوی مسدود» و حذف ردیف دیده نشد — حساب دوم را دستی بررسی کنید`);
      return this.ack(q, "FAILED", "close not confirmed", "CLOSE", res.clickMs);
    }
    await this.saveFollower(withCopy({ ...this.follower, status: "READY" }, id, { state: "CLOSED", closedAtMs: conf.atMs }));
    if (lastOne && conf.value.b !== 0) {
      await this.halt("BLOCKED_NOT_ZERO", `آخرین کپی بسته شد ولی «پرتفوی مسدود» حساب دوم صفر نشد (${conf.value.b})`);
      return this.ack(q, "FAILED", "blocked not zero", "CLOSE", res.clickMs, conf.atMs);
    }
    await this.recordCycle(id, q, res.clickMs);
    this.d.log("info", "COPIER_CLOSE_CONFIRMED", `کپی ${id} در حساب دوم بسته شد (تأیید با کاهش «پرتفوی مسدود»${lastOne ? " به صفر" : ""}).`);
    await this.ack(q, "CONFIRMED", "بسته شد", "CLOSE", res.clickMs, conf.atMs);
  }

  private async recordCycle(id: string, q: Queued, closeClickMs: number | null): Promise<void> {
    const lat = (await this.d.kv.read(COPIER_KEYS.latency, (x: unknown): x is LatencyRecord[] => Array.isArray(x))) ?? [];
    const open = lat.find((r) => r.leaderEventId === `${id}.OPEN` && r.result === "CONFIRMED");
    const rec: CycleRecord = {
      leaderTradeId: id,
      label: this.label,
      openConfirmed: !!open,
      closeConfirmed: closeClickMs !== null,
      openDetectToClickMs: open && open.timing.followerClickMs !== null && open.timing.leaderDetectMs !== null ? Math.round(open.timing.followerClickMs - open.timing.leaderDetectMs) : null,
      closeDetectToClickMs: closeClickMs !== null ? Math.round(closeClickMs - q.env.detectedMs) : null,
      atUtc: new Date(this.d.now()).toISOString(),
    };
    const list = (await this.d.kv.read(COPIER_KEYS.cycles, (x: unknown): x is CycleRecord[] => Array.isArray(x))) ?? [];
    await this.d.kv.write(COPIER_KEYS.cycles, [...list, rec].slice(-500)).catch(() => undefined);
    if (rec.openConfirmed && rec.closeConfirmed) await this.saveFollower({ ...this.follower, cyclesOk: this.follower.cyclesOk + 1 });
  }
}

function facts(r: OpenTradeRowRead): { side: OpenTradeRowRead["side"]; volume: number; price: number | null; tp: number | null; sl: number | null } {
  return { side: r.side, volume: r.volume, price: r.price, tp: r.tp, sl: r.sl };
}

// «زمان» is left out on purpose: a relative time text may change on rows that were already there.
const key = (r: OpenTradeRowRead) => `${r.side}|${r.volume}|${r.price}|${r.tp}|${r.sl}`;

/** Rows in `now` that were not in `before` (multiset difference). */
export function newRows(before: readonly OpenTradeRowRead[], now: readonly OpenTradeRowRead[]): OpenTradeRowRead[] {
  const rest = [...before.map(key)];
  const out: OpenTradeRowRead[] = [];
  for (const r of now) {
    const i = rest.indexOf(key(r));
    if (i >= 0) rest.splice(i, 1);
    else out.push(r);
  }
  return out;
}
