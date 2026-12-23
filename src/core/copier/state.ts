/**
 * TRADE COPIER shared state: storage keys, owner config, link status and the content ⇄ service-worker
 * messages (1.3.0-dev). DOM-free.
 *
 * Storage (chrome.storage.local of EACH browser separately):
 *   config   — written by the popup: role (OFF / LEADER / FOLLOWER), pairing code, TP/SL-meaning confirmation.
 *   command  — written by the popup, read by the follower page: ARM / RESET (with a timestamp).
 *   follower — FollowerDoc persisted by the follower page (survives reload; HALTED stays HALTED).
 *   link     — LinkStatus written by the service worker (relay connection, peer, halt) for the popup.
 *   latency  — last LatencyRecords (follower: full chain; leader: from ACKs).
 *   cycles   — completed demo copy cycles (exportable for the real-market lock; FIXTURE never counts).
 */
import { hmacHex, type CopierBody, type CopierRole, type Envelope } from "./protocol";

export const COPIER_KEYS = {
  config: "dg.copier.config.v1",
  command: "dg.copier.command.v1",
  follower: "dg.copier.follower.v1",
  link: "dg.copier.link.v1",
  latency: "dg.copier.latency.v1",
  cycles: "dg.copier.cycles.v1",
} as const;

export type CopierRoleSetting = "OFF" | CopierRole;

export interface CopierConfig {
  readonly role: CopierRoleSetting;
  readonly pairingCode: string | null;
  /** Follower: the owner confirmed the «حد سود»/«حد ضرر» order inputs take the same PRICE levels the row shows. */
  readonly tpSlMeaningConfirmed: boolean;
}

export const DEFAULT_COPIER_CONFIG: CopierConfig = Object.freeze({ role: "OFF", pairingCode: null, tpSlMeaningConfirmed: false });

export function isCopierConfig(x: unknown): x is CopierConfig {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  return ["OFF", "LEADER", "FOLLOWER"].includes(c["role"] as string) && (c["pairingCode"] === null || typeof c["pairingCode"] === "string") && typeof c["tpSlMeaningConfirmed"] === "boolean";
}

export interface CopierCommand {
  readonly cmd: "ARM" | "RESET";
  readonly atMs: number;
  /** ARM only: the typed acknowledgement «کپی دمو». */
  readonly ack?: string;
}

export const ARM_ACK = "کپی دمو";

export function isCopierCommand(x: unknown): x is CopierCommand {
  if (typeof x !== "object" || x === null) return false;
  const c = x as Record<string, unknown>;
  return (c["cmd"] === "ARM" || c["cmd"] === "RESET") && typeof c["atMs"] === "number";
}

export interface HaltInfo {
  readonly code: string;
  readonly reasonFa: string;
  readonly atMs: number;
  readonly origin: CopierRole;
}

export interface LinkStatus {
  readonly role: CopierRoleSetting;
  readonly state: "OFF" | "BAD_CODE" | "CONNECTING" | "AUTHED" | "ERROR";
  readonly peer: boolean;
  readonly lastErrorFa: string | null;
  readonly halt: HaltInfo | null;
  readonly lastEventFa: string | null;
  readonly pageTabs: number;
  readonly rttMs: number | null;
  readonly updatedAtMs: number;
}

export const OFF_LINK: LinkStatus = Object.freeze({ role: "OFF", state: "OFF", peer: false, lastErrorFa: null, halt: null, lastEventFa: null, pageTabs: 0, rttMs: null, updatedAtMs: 0 });

export function isLinkStatus(x: unknown): x is LinkStatus {
  return typeof x === "object" && x !== null && typeof (x as Record<string, unknown>)["state"] === "string" && typeof (x as Record<string, unknown>)["peer"] === "boolean";
}

export interface CycleRecord {
  readonly leaderTradeId: string;
  readonly label: "FIXTURE" | "DEMO";
  readonly openConfirmed: boolean;
  readonly closeConfirmed: boolean;
  readonly openDetectToClickMs: number | null;
  readonly closeDetectToClickMs: number | null;
  readonly atUtc: string;
}

/** Session id both sides derive from the pairing secret (a new relay start ⇒ a new session). */
export async function sessionFromSecret(secret: string): Promise<string> {
  return `s${(await hmacHex(secret, "dg-copier-session")).slice(0, 20)}`;
}

// ───────────────────────────── content ⇄ service worker ─────────────────────────────

export type CopierMsg =
  /** Content → SW: this tab is a copier page in `role` (sent on load and every 15 s). */
  | { readonly type: "COPIER_HELLO"; readonly role: CopierRoleSetting }
  /** Leader content → SW: an observed event to sign and send (detectedMs = hi-res wall ms). */
  | { readonly type: "COPIER_LEADER_EVENT"; readonly eventId: string; readonly detectedMs: number; readonly body: CopierBody }
  /** Follower content → SW: result of one leader event (ACK or HALT body). */
  | { readonly type: "COPIER_FOLLOWER_REPORT"; readonly eventId: string; readonly body: CopierBody }
  /** SW → follower content: a VERIFIED leader envelope plus relay / receive stamps. */
  | { readonly type: "COPIER_DELIVER"; readonly env: Envelope; readonly relayInMs: number | null; readonly relayOutMs: number | null; readonly recvMs: number }
  /** SW → follower content: the link rejected something (bad MAC, stale, replay, two follower tabs…) ⇒ HALT. */
  | { readonly type: "COPIER_LOCAL_HALT"; readonly code: string; readonly reasonFa: string };

export function isCopierMsg(x: unknown): x is CopierMsg {
  if (typeof x !== "object" || x === null) return false;
  const t = (x as { type?: unknown }).type;
  return t === "COPIER_HELLO" || t === "COPIER_LEADER_EVENT" || t === "COPIER_FOLLOWER_REPORT" || t === "COPIER_DELIVER" || t === "COPIER_LOCAL_HALT";
}
