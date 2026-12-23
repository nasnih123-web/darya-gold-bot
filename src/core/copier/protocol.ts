/**
 * TRADE COPIER wire protocol (1.3.0-dev) — DOM-free, shared by the extension service worker and the
 * local relay (copier-relay/).
 *
 * Why a relay at all: two extensions living in two DIFFERENT browsers (Chrome + Edge, or two Chrome
 * profiles) have no shared storage and no direct channel (chrome.runtime messaging, BroadcastChannel and
 * storage are all per profile). The smallest honest bridge is a tiny WebSocket relay bound to
 * 127.0.0.1 on the same PC; nothing leaves the machine.
 *
 * Integrity: every envelope carries an HMAC-SHA256 over its canonical JSON, keyed by the pairing secret
 * (printed by the relay, pasted into the leader popup, shown there and typed into the follower popup).
 * The secret itself never travels on the socket (challenge–response with the relay, see pairing.ts).
 * The follower rejects a bad MAC, a replayed/out-of-order seq, a different session or a STALE event
 * (older than maxEventAgeMs) — a late OPEN is never executed; it halts the follower instead.
 */

export const COPIER_PROTOCOL = "dg-copier/1" as const;

export type CopySide = "BUY" | "SELL";
export type CopierRole = "LEADER" | "FOLLOWER";

/** What the leader's «معاملات باز» row shows for one trade (OBSERVED on the leader page). */
export interface TradeFacts {
  readonly side: CopySide;
  /** Units («مقدار»), positive integer on the demo mazaneh page. */
  readonly volume: number;
  /** Entry price shown in the row (informational: the follower's fill may differ). */
  readonly price: number | null;
  /** «حد سود» shown in the row; null = not set ("-"). */
  readonly tp: number | null;
  /** «حد ضرر» shown in the row; null = not set ("-"). */
  readonly sl: number | null;
}

export type CopierBody =
  | {
      readonly kind: "OPEN";
      readonly leaderTradeId: string;
      readonly facts: TradeFacts;
      /** «سریع» tab and «یک واحدی» portfolio type read on the LEADER page at detection. */
      readonly leaderOrderTab: "QUICK" | "ORDER" | "UNKNOWN";
      readonly leaderPortfolioType: "UNIT" | "HALF_UNIT" | "UNKNOWN";
      /** How the open was detected: a new row, confirmed (or not yet) by a blocked-amount increase. */
      readonly blockedIncreased: boolean | null;
    }
  | { readonly kind: "CLOSE"; readonly leaderTradeId: string; readonly facts: TradeFacts; readonly blockedDecreased: boolean | null }
  | {
      readonly kind: "MODIFY";
      readonly leaderTradeId: string;
      readonly facts: TradeFacts;
      readonly before: { readonly tp: number | null; readonly sl: number | null };
    }
  | { readonly kind: "BASELINE"; readonly leaderOpenAtStart: number }
  | { readonly kind: "HALT"; readonly reasonFa: string; readonly code: string }
  | {
      readonly kind: "ACK";
      readonly leaderEventId: string;
      readonly result: "CONFIRMED" | "FAILED" | "SKIPPED" | "HALTED";
      readonly detailFa: string;
      readonly timing: LatencyTiming;
      /** Which leader event kind this answers. */
      readonly actionKind: "OPEN" | "CLOSE" | "OTHER";
      /** FIXTURE when the follower page carries the local fixture marker; DEMO otherwise. */
      readonly label: "FIXTURE" | "DEMO";
    };

/** All wall times are high-resolution epoch ms (performance.timeOrigin + performance.now()) on ONE PC. */
export interface LatencyTiming {
  readonly leaderDetectMs: number | null;
  readonly leaderSentMs: number | null;
  readonly relayInMs: number | null;
  readonly relayOutMs: number | null;
  readonly followerRecvMs: number | null;
  readonly followerClickMs: number | null;
  readonly followerConfirmMs: number | null;
}

export interface Envelope {
  readonly proto: typeof COPIER_PROTOCOL;
  /** Random per pairing (leader-generated); the follower accepts only the session it paired with. */
  readonly session: string;
  readonly from: CopierRole;
  /** Strictly increasing per sender per session. */
  readonly seq: number;
  readonly eventId: string;
  /** Hi-res wall ms when the sender DETECTED the fact (leader) or produced the message. */
  readonly detectedMs: number;
  readonly sentMs: number;
  readonly body: CopierBody;
  /** HMAC-SHA256 hex over canonical(envelope without mac). */
  readonly mac: string;
}

export type UnsignedEnvelope = Omit<Envelope, "mac">;

// ───────────────────────────── canonical JSON + HMAC ─────────────────────────────

/** Deterministic JSON: object keys sorted, no whitespace; numbers must be finite. */
export function canonical(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("non-finite number");
    return JSON.stringify(v);
  }
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  throw new Error(`unsupported type ${typeof v}`);
}

const enc = new TextEncoder();
const hex = (b: ArrayBuffer): string => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

/** Minimal WebCrypto surface (browser, MV3 service worker and Node ≥ 20 globalThis.crypto). */
export interface SubtleLike {
  importKey(format: "raw", keyData: Uint8Array, algorithm: { name: "HMAC"; hash: "SHA-256" }, extractable: false, usages: ["sign"]): Promise<CryptoKey>;
  sign(algorithm: "HMAC", key: CryptoKey, data: Uint8Array): Promise<ArrayBuffer>;
}

const subtle = (): SubtleLike => {
  const s = (globalThis as { crypto?: { subtle?: SubtleLike } }).crypto?.subtle;
  if (!s) throw new Error("WebCrypto unavailable");
  return s;
};

export async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await subtle().importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await subtle().sign("HMAC", key, enc.encode(data)));
}

/** Constant-time string compare (equal length hex). */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function signEnvelope(secret: string, e: UnsignedEnvelope): Promise<Envelope> {
  return { ...e, mac: await hmacHex(secret, `env|${canonical(e)}`) };
}

// ───────────────────────────── validation ─────────────────────────────

const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isNumOrNull = (x: unknown): boolean => x === null || isNum(x);
const isStr = (x: unknown, max = 200): x is string => typeof x === "string" && x.length > 0 && x.length <= max;
const ID = /^[A-Za-z0-9_.:-]{1,80}$/;

export function isTradeFacts(x: unknown): x is TradeFacts {
  if (typeof x !== "object" || x === null) return false;
  const f = x as Record<string, unknown>;
  return (f["side"] === "BUY" || f["side"] === "SELL") && isNum(f["volume"]) && (f["volume"] as number) > 0 && isNumOrNull(f["price"]) && isNumOrNull(f["tp"]) && isNumOrNull(f["sl"]);
}

function isTiming(x: unknown): x is LatencyTiming {
  if (typeof x !== "object" || x === null) return false;
  const t = x as Record<string, unknown>;
  return ["leaderDetectMs", "leaderSentMs", "relayInMs", "relayOutMs", "followerRecvMs", "followerClickMs", "followerConfirmMs"].every((k) => isNumOrNull(t[k]));
}

export function isBody(x: unknown): x is CopierBody {
  if (typeof x !== "object" || x === null) return false;
  const b = x as Record<string, unknown>;
  switch (b["kind"]) {
    case "OPEN":
      return (
        isStr(b["leaderTradeId"], 80) && ID.test(b["leaderTradeId"] as string) && isTradeFacts(b["facts"]) &&
        ["QUICK", "ORDER", "UNKNOWN"].includes(b["leaderOrderTab"] as string) &&
        ["UNIT", "HALF_UNIT", "UNKNOWN"].includes(b["leaderPortfolioType"] as string) &&
        (b["blockedIncreased"] === null || typeof b["blockedIncreased"] === "boolean")
      );
    case "CLOSE":
      return isStr(b["leaderTradeId"], 80) && ID.test(b["leaderTradeId"] as string) && isTradeFacts(b["facts"]) && (b["blockedDecreased"] === null || typeof b["blockedDecreased"] === "boolean");
    case "MODIFY": {
      const bf = b["before"] as Record<string, unknown> | undefined;
      return isStr(b["leaderTradeId"], 80) && isTradeFacts(b["facts"]) && !!bf && isNumOrNull(bf["tp"]) && isNumOrNull(bf["sl"]);
    }
    case "BASELINE":
      return Number.isInteger(b["leaderOpenAtStart"]) && (b["leaderOpenAtStart"] as number) >= 0;
    case "HALT":
      return isStr(b["reasonFa"], 600) && isStr(b["code"], 60);
    case "ACK":
      return (
        isStr(b["leaderEventId"], 80) && ["CONFIRMED", "FAILED", "SKIPPED", "HALTED"].includes(b["result"] as string) && typeof b["detailFa"] === "string" && (b["detailFa"] as string).length <= 600 && isTiming(b["timing"]) &&
        ["OPEN", "CLOSE", "OTHER"].includes(b["actionKind"] as string) && (b["label"] === "FIXTURE" || b["label"] === "DEMO")
      );
    default:
      return false;
  }
}

export function isEnvelopeShape(x: unknown): x is Envelope {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Record<string, unknown>;
  return (
    e["proto"] === COPIER_PROTOCOL &&
    isStr(e["session"], 64) && ID.test(e["session"] as string) &&
    (e["from"] === "LEADER" || e["from"] === "FOLLOWER") &&
    Number.isInteger(e["seq"]) && (e["seq"] as number) >= 1 &&
    isStr(e["eventId"], 80) && ID.test(e["eventId"] as string) &&
    isNum(e["detectedMs"]) && isNum(e["sentMs"]) &&
    isBody(e["body"]) &&
    typeof e["mac"] === "string" && /^[0-9a-f]{64}$/.test(e["mac"] as string)
  );
}

export type VerifyResult = { readonly ok: true; readonly env: Envelope } | { readonly ok: false; readonly code: "SHAPE" | "MAC" | "SESSION" | "ROLE" | "REPLAY" | "STALE" | "FUTURE"; readonly detail: string };

export const DEFAULT_MAX_EVENT_AGE_MS = 5_000;

/**
 * Receiver-side check. `lastSeq` = highest seq accepted from this sender in this session (0 = none).
 * STALE: the event was detected more than maxAgeMs ago (on the same PC clock) ⇒ never executed.
 */
export async function verifyEnvelope(
  secret: string,
  raw: unknown,
  want: { readonly session: string; readonly from: CopierRole; readonly lastSeq: number; readonly nowMs: number; readonly maxAgeMs?: number },
): Promise<VerifyResult> {
  if (!isEnvelopeShape(raw)) return { ok: false, code: "SHAPE", detail: "envelope shape invalid" };
  const { mac, ...rest } = raw;
  const expect = await hmacHex(secret, `env|${canonical(rest)}`);
  if (!safeEqual(expect, mac)) return { ok: false, code: "MAC", detail: "HMAC mismatch" };
  if (raw.session !== want.session) return { ok: false, code: "SESSION", detail: `session ${raw.session} ≠ ${want.session}` };
  if (raw.from !== want.from) return { ok: false, code: "ROLE", detail: `from ${raw.from} ≠ ${want.from}` };
  if (raw.seq <= want.lastSeq) return { ok: false, code: "REPLAY", detail: `seq ${raw.seq} ≤ ${want.lastSeq}` };
  const age = want.nowMs - raw.detectedMs;
  if (age < -1_000) return { ok: false, code: "FUTURE", detail: `detected ${Math.round(-age)} ms in the future` };
  if (age > (want.maxAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS)) return { ok: false, code: "STALE", detail: `event age ${Math.round(age)} ms` };
  return { ok: true, env: raw };
}

/** Hi-res wall clock (epoch ms with sub-ms fraction) — comparable across browsers/processes on one PC. */
export function hiResNow(): number {
  const p = (globalThis as { performance?: { timeOrigin?: number; now?: () => number } }).performance;
  if (p && typeof p.timeOrigin === "number" && typeof p.now === "function") return p.timeOrigin + p.now();
  return Date.now();
}
