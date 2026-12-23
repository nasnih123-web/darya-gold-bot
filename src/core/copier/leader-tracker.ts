/**
 * LEADER side of the trade copier — pure diff of «معاملات باز» snapshots into copier events (1.3.0-dev).
 *
 * The leader page is OBSERVED ONLY: the owner trades by hand; nothing on the leader page is ever clicked
 * or written. The content script feeds a snapshot on every DOM mutation of the open-trades table and on
 * every blocked-amount change; this module decides what happened.
 *
 * Identity of a trade row = side + volume + entry price + time text (an open trade's entry never
 * changes). TP/SL are NOT part of the identity: a change in them on a known row is a MODIFY.
 *  - First readable snapshot = BASELINE: trades already open when copying starts are tracked but never
 *    copied, and their closes are never sent (the follower starts flat).
 *  - A row that appears = OPEN (carries whether the blocked amount rose since the last snapshot).
 *  - A row that disappears = CLOSE (carries whether the blocked amount fell).
 *  - Unreadable table while the blocked amount changes = HALT (the leader can no longer see what the owner
 *    did; copying blind is not allowed).
 */
import type { CopySide, TradeFacts } from "./protocol";

export interface LeaderRow extends TradeFacts {
  /** «زمان» cell text as shown (part of the identity). */
  readonly timeText: string;
}

export interface LeaderSnapshot {
  readonly atMs: number;
  /** false = the open-trades table could not be read unambiguously (tab not selected, header missing, …). */
  readonly readable: boolean;
  readonly problemFa: string | null;
  readonly rows: readonly LeaderRow[];
  readonly blocked: number | null;
  readonly orderTab: "QUICK" | "ORDER" | "UNKNOWN";
  readonly portfolioType: "UNIT" | "HALF_UNIT" | "UNKNOWN";
}

export interface TrackedTrade {
  readonly id: string;
  readonly row: LeaderRow;
  readonly baseline: boolean;
  readonly openedAtMs: number;
}

export type LeaderEvent =
  | { readonly kind: "BASELINE"; readonly atMs: number; readonly leaderOpenAtStart: number }
  | { readonly kind: "OPEN"; readonly atMs: number; readonly trade: TrackedTrade; readonly blockedIncreased: boolean | null; readonly orderTab: LeaderSnapshot["orderTab"]; readonly portfolioType: LeaderSnapshot["portfolioType"] }
  | { readonly kind: "CLOSE"; readonly atMs: number; readonly trade: TrackedTrade; readonly blockedDecreased: boolean | null }
  | { readonly kind: "MODIFY"; readonly atMs: number; readonly trade: TrackedTrade; readonly before: { readonly tp: number | null; readonly sl: number | null } }
  | { readonly kind: "HALT"; readonly atMs: number; readonly code: string; readonly reasonFa: string };

export const rowKey = (r: { side: CopySide; volume: number; price: number | null; timeText: string }): string => `${r.side}|${r.volume}|${r.price ?? "?"}|${r.timeText}`;

export class LeaderTracker {
  private trades: TrackedTrade[] = [];
  private started = false;
  private lastBlocked: number | null = null;
  private seq = 0;
  halted = false;

  constructor(private readonly idPrefix: string) {}

  get open(): readonly TrackedTrade[] {
    return this.trades;
  }

  get baselineDone(): boolean {
    return this.started;
  }

  private nextId(): string {
    this.seq += 1;
    return `${this.idPrefix}-${this.seq}`;
  }

  /** Feed one snapshot; returns the events it implies, in order (closes before opens). */
  update(s: LeaderSnapshot): LeaderEvent[] {
    if (this.halted) return [];
    const blockedChanged = s.blocked !== null && this.lastBlocked !== null && s.blocked !== this.lastBlocked;
    if (!s.readable) {
      if (this.started && blockedChanged) {
        this.halted = true;
        return [{ kind: "HALT", atMs: s.atMs, code: "LEADER_BLIND", reasonFa: `جدول «معاملات باز» حساب اصلی خوانا نیست (${s.problemFa ?? "نامشخص"}) ولی «پرتفوی مسدود» تغییر کرد — کپی متوقف شد` }];
      }
      if (s.blocked !== null) this.lastBlocked = s.blocked;
      return [];
    }
    const bad = s.rows.find((r) => r.price === null || r.timeText === "");
    if (bad) {
      if (!this.started) return [];
      this.halted = true;
      return [{ kind: "HALT", atMs: s.atMs, code: "LEADER_ROW_UNREADABLE", reasonFa: "قیمت یا زمان یک ردیف «معاملات باز» حساب اصلی خوانده نشد — کپی متوقف شد" }];
    }
    if (!this.started) {
      this.started = true;
      this.trades = s.rows.map((row) => ({ id: this.nextId(), row, baseline: true, openedAtMs: s.atMs }));
      this.lastBlocked = s.blocked;
      return [{ kind: "BASELINE", atMs: s.atMs, leaderOpenAtStart: s.rows.length }];
    }
    const out: LeaderEvent[] = [];
    // Multiset match on identity.
    const remaining = [...s.rows];
    const kept: TrackedTrade[] = [];
    const closed: TrackedTrade[] = [];
    for (const t of this.trades) {
      const i = remaining.findIndex((r) => rowKey(r) === rowKey(t.row));
      if (i < 0) closed.push(t);
      else {
        const now = remaining.splice(i, 1)[0] as LeaderRow;
        if (now.tp !== t.row.tp || now.sl !== t.row.sl) {
          const nt: TrackedTrade = { ...t, row: now };
          kept.push(nt);
          if (!t.baseline) out.push({ kind: "MODIFY", atMs: s.atMs, trade: nt, before: { tp: t.row.tp, sl: t.row.sl } });
        } else kept.push(t);
      }
    }
    const blockedDown = s.blocked !== null && this.lastBlocked !== null ? s.blocked < this.lastBlocked : null;
    const blockedUp = s.blocked !== null && this.lastBlocked !== null ? s.blocked > this.lastBlocked : null;
    // A row whose «زمان» text changed (e.g. a relative time) must not look like close + open. Same side,
    // volume and entry price with an unchanged blocked amount ⇒ the same trade, re-keyed. Same side and
    // volume but a different price with an unchanged blocked amount ⇒ ambiguous ⇒ HALT (never guess).
    if (closed.length && remaining.length && blockedChanged === false) {
      for (const t of [...closed]) {
        const i = remaining.findIndex((r) => r.side === t.row.side && r.volume === t.row.volume && r.price === t.row.price);
        if (i >= 0) {
          const now = remaining.splice(i, 1)[0] as LeaderRow;
          closed.splice(closed.indexOf(t), 1);
          kept.push({ ...t, row: now });
        }
      }
      if (closed.some((t) => remaining.some((r) => r.side === t.row.side && r.volume === t.row.volume))) {
        this.halted = true;
        return [{ kind: "HALT", atMs: s.atMs, code: "LEADER_AMBIGUOUS_CHANGE", reasonFa: "در حساب اصلی یک ردیف ناپدید و ردیف مشابهی (همان نوع و حجم) ظاهر شد بی‌آنکه «پرتفوی مسدود» تغییر کند — تشخیص بستن/بازکردن مبهم است؛ کپی متوقف شد" }];
      }
    }
    for (const t of closed) if (!t.baseline) out.unshift({ kind: "CLOSE", atMs: s.atMs, trade: t, blockedDecreased: blockedDown });
    for (const row of remaining) {
      const t: TrackedTrade = { id: this.nextId(), row, baseline: false, openedAtMs: s.atMs };
      kept.push(t);
      out.push({ kind: "OPEN", atMs: s.atMs, trade: t, blockedIncreased: blockedUp, orderTab: s.orderTab, portfolioType: s.portfolioType });
    }
    this.trades = kept;
    if (s.blocked !== null) this.lastBlocked = s.blocked;
    return out;
  }
}
