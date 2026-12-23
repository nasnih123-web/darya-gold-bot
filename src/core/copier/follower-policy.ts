/**
 * FOLLOWER side of the trade copier — pure policy and persisted state (1.3.0-dev). DOM-free.
 *
 * Decides, for every verified leader event, whether the follower may act, and records the outcome.
 * The DOM work (type the volume, fill TP/SL, ONE click, confirm by the blocked amount) is done by the
 * gated DomPageActuator; this module never touches the page.
 *
 * Hard rules (owner spec 2026-12-24):
 *  - The follower must START FLAT (no open trade, blocked amount 0) — pre-flight; trades the leader had
 *    open before copying began are never copied.
 *  - One action at a time, in leader order. One click per action, NO automatic retry.
 *  - Any mismatch or failure ⇒ HALTED (persisted, survives reload). While HALTED nothing is ever clicked
 *    again until the OWNER presses reset in the follower popup — and reset leads back to pre-flight.
 *  - MODIFY (leader changed TP/SL) is not copied: editing a follower row needs the «ویرایش» dialog,
 *    which has never been observed ⇒ HALT with a request to edit by hand.
 *  - The leader must be on «سریع» / «یک واحدی», exactly what the follower is required to use.
 */
import type { CopierBody, TradeFacts } from "./protocol";

export type FollowerStatus = "OFF" | "NEEDS_PREFLIGHT" | "READY" | "BUSY" | "HALTED";

export type CopyState = "OPENING" | "OPEN" | "CLOSING" | "CLOSED" | "CLOSED_BY_SITE";

export interface CopyRecord {
  readonly leaderTradeId: string;
  readonly facts: TradeFacts;
  readonly state: CopyState;
  /** The follower's own row identity, read right after the open was confirmed. */
  readonly followerRow: { readonly price: number | null; readonly timeText: string } | null;
  readonly openEventId: string;
  readonly openedAtMs: number | null;
  readonly closedAtMs: number | null;
}

export interface FollowerDoc {
  readonly v: 1;
  readonly status: FollowerStatus;
  readonly session: string | null;
  readonly lastSeq: number;
  readonly copies: readonly CopyRecord[];
  readonly halt: { readonly code: string; readonly reasonFa: string; readonly atMs: number } | null;
  /** Completed open+close cycles (both confirmed) — counted toward the real-market lock (demo only). */
  readonly cyclesOk: number;
  readonly armedAtMs: number | null;
  /** Reasons the last pre-flight failed (shown in the follower popup). */
  readonly preflightFa?: readonly string[];
}

export const EMPTY_FOLLOWER: FollowerDoc = Object.freeze({ v: 1, status: "OFF", session: null, lastSeq: 0, copies: [], halt: null, cyclesOk: 0, armedAtMs: null });

export function isFollowerDoc(x: unknown): x is FollowerDoc {
  if (typeof x !== "object" || x === null) return false;
  const d = x as Record<string, unknown>;
  return d["v"] === 1 && ["OFF", "NEEDS_PREFLIGHT", "READY", "BUSY", "HALTED"].includes(d["status"] as string) && Array.isArray(d["copies"]) && typeof d["lastSeq"] === "number" && typeof d["cyclesOk"] === "number";
}

export type Decision =
  | { readonly action: "OPEN"; readonly leaderTradeId: string; readonly facts: TradeFacts }
  | { readonly action: "CLOSE"; readonly copy: CopyRecord }
  | { readonly action: "SKIP"; readonly whyFa: string }
  | { readonly action: "HALT"; readonly code: string; readonly reasonFa: string }
  | { readonly action: "IGNORE"; readonly whyFa: string };

export interface PreflightInput {
  readonly followerOpenRows: number | null;
  readonly followerBlocked: number | null;
  readonly orderTab: "QUICK" | "ORDER" | "UNKNOWN";
  readonly portfolioType: "UNIT" | "HALF_UNIT" | "UNKNOWN";
  readonly strategyIdle: boolean;
  readonly readinessFa: readonly string[];
}

/** Pre-flight before the follower may copy anything. Empty list = pass. */
export function preflight(p: PreflightInput): string[] {
  const r: string[] = [...p.readinessFa];
  if (p.followerOpenRows === null) r.push("جدول «معاملات باز» حساب دوم خوانده نشد (زبانهٔ «معاملات باز» را باز کنید)");
  else if (p.followerOpenRows > 0) r.push(`حساب دوم ${p.followerOpenRows} معاملهٔ باز دارد — دنبال‌کننده باید بدون معاملهٔ باز شروع کند`);
  if (p.followerBlocked === null) r.push("«پرتفوی مسدود» حساب دوم خوانده نشد");
  else if (p.followerBlocked !== 0) r.push("«پرتفوی مسدود» حساب دوم صفر نیست — باید بدون معاملهٔ باز شروع کند");
  if (p.orderTab !== "QUICK") r.push("زبانهٔ «سریع» در «ثبت سفارش» حساب دوم انتخاب نشده");
  if (p.portfolioType !== "UNIT") r.push("«نوع پرتفو» حساب دوم «یک واحدی» نیست");
  if (!p.strategyIdle) r.push("ربات تأخیر (ماشین حالت) در همین صفحه فعال است — کپی و ربات هم‌زمان مجاز نیستند");
  return r;
}

export function halted(d: FollowerDoc, code: string, reasonFa: string, atMs: number): FollowerDoc {
  return { ...d, status: "HALTED", halt: d.halt ?? { code, reasonFa, atMs } };
}

/** What to do with one verified leader event. Pure: the caller applies state changes. */
export function decide(d: FollowerDoc, body: CopierBody): Decision {
  if (d.status === "HALTED") return { action: "IGNORE", whyFa: "دنبال‌کننده متوقف است — تا بازنشانی مالک هیچ کلیکی انجام نمی‌شود" };
  if (body.kind === "BASELINE") return { action: "SKIP", whyFa: `حساب اصلی هنگام شروع ${body.leaderOpenAtStart} معاملهٔ باز داشت — کپی نمی‌شوند` };
  if (body.kind === "HALT") return { action: "HALT", code: `LEADER_${body.code}`, reasonFa: `حساب اصلی: ${body.reasonFa}` };
  if (body.kind === "ACK") return { action: "IGNORE", whyFa: "ACK برای دنبال‌کننده معنا ندارد" };
  if (d.status !== "READY") return { action: "HALT", code: "NOT_READY", reasonFa: `رویداد ${body.kind} رسید ولی دنبال‌کننده آماده نبود (${d.status}) — برای جلوگیری از ناهماهنگی متوقف شد` };
  if (body.kind === "MODIFY") {
    return { action: "HALT", code: "MODIFY_NOT_SUPPORTED", reasonFa: `حد سود/ضرر معاملهٔ ${body.leaderTradeId} در حساب اصلی تغییر کرد (${fmt(body.before.tp)}/${fmt(body.before.sl)} → ${fmt(body.facts.tp)}/${fmt(body.facts.sl)}). ویرایش خودکار پشتیبانی نمی‌شود؛ در حساب دوم دستی اعمال کنید و سپس بازنشانی کنید` };
  }
  if (body.kind === "OPEN") {
    if (d.copies.some((c) => c.leaderTradeId === body.leaderTradeId)) return { action: "HALT", code: "DUPLICATE_OPEN", reasonFa: `رویداد بازکردن تکراری برای ${body.leaderTradeId}` };
    if (body.leaderOrderTab !== "QUICK") return { action: "HALT", code: "LEADER_TAB", reasonFa: "حساب اصلی با زبانهٔ «سریع» معامله نکرد (اوردر/نامشخص) — کپی نمی‌شود" };
    if (body.leaderPortfolioType !== "UNIT") return { action: "HALT", code: "LEADER_PORTFOLIO_TYPE", reasonFa: "«نوع پرتفو» حساب اصلی «یک واحدی» نیست — کپی نمی‌شود" };
    if (!Number.isInteger(body.facts.volume) || body.facts.volume <= 0) return { action: "HALT", code: "BAD_VOLUME", reasonFa: `حجم ${body.facts.volume} عدد صحیح مثبت نیست` };
    return { action: "OPEN", leaderTradeId: body.leaderTradeId, facts: body.facts };
  }
  // CLOSE
  const copy = d.copies.find((c) => c.leaderTradeId === body.leaderTradeId);
  if (!copy) return { action: "SKIP", whyFa: `معاملهٔ ${body.leaderTradeId} در حساب دوم کپی نشده بود (باز قبل از شروع کپی)` };
  if (copy.state === "CLOSED" || copy.state === "CLOSED_BY_SITE") return { action: "SKIP", whyFa: "کپی این معامله قبلاً بسته شده است" };
  if (copy.state !== "OPEN") return { action: "HALT", code: "CLOSE_WHILE_" + copy.state, reasonFa: `بستن ${body.leaderTradeId} رسید ولی کپی در وضعیت ${copy.state} است` };
  if (copy.facts.side !== body.facts.side || copy.facts.volume !== body.facts.volume) return { action: "HALT", code: "CLOSE_MISMATCH", reasonFa: "جهت/حجم بستن با کپی ثبت‌شده نمی‌خواند" };
  return { action: "CLOSE", copy };
}

const fmt = (n: number | null): string => (n === null ? "-" : String(n));

export function withCopy(d: FollowerDoc, leaderTradeId: string, patch: Partial<CopyRecord> & { facts?: TradeFacts }): FollowerDoc {
  const i = d.copies.findIndex((c) => c.leaderTradeId === leaderTradeId);
  if (i < 0) {
    const rec: CopyRecord = { leaderTradeId, facts: patch.facts as TradeFacts, state: patch.state ?? "OPENING", followerRow: patch.followerRow ?? null, openEventId: patch.openEventId ?? "", openedAtMs: patch.openedAtMs ?? null, closedAtMs: patch.closedAtMs ?? null };
    return { ...d, copies: [...d.copies, rec].slice(-200) };
  }
  const copies = [...d.copies];
  copies[i] = { ...(copies[i] as CopyRecord), ...patch };
  return { ...d, copies };
}

/** Open copies (OPENING/OPEN/CLOSING) — used by the halt alert so the owner knows what to manage by hand. */
export const liveCopies = (d: FollowerDoc): CopyRecord[] => d.copies.filter((c) => c.state === "OPENING" || c.state === "OPEN" || c.state === "CLOSING");
