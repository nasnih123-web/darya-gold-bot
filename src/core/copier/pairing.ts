/**
 * Pairing between the two browsers through the local relay (1.3.0-dev).
 *
 * The relay (copier-relay/) binds 127.0.0.1 on a RANDOM free port and prints ONE pairing code:
 *     DGC1-<port>-<secret>       e.g. DGC1-51873-XXXXXXXXXXXXXXXXXXXXXXXXXX
 * The owner pastes it into the LEADER popup (which shows it back for copying) and types it into the
 * FOLLOWER popup. The secret (26 base32 chars ≈ 130 bits) never travels on the socket:
 *   relay → client  {t:"challenge", proto, nonce}
 *   client → relay  {t:"auth", role, cnonce, proof = HMAC(secret, "auth|role|nonce|cnonce")}
 *   relay → client  {t:"ok", proof = HMAC(secret, "relay|role|cnonce|nonce")}   (mutual: the client
 *                   verifies the relay knows the secret too, so a different local process listening on
 *                   that port cannot impersonate it)
 * Only ws://127.0.0.1:<port> is ever dialled; a pairing code for any other host is not representable.
 */
import { COPIER_PROTOCOL, hmacHex, safeEqual, type CopierRole } from "./protocol";

export const PAIRING_PREFIX = "DGC1";
const B32 = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I, O, 0, 1 (typed by hand)
export const SECRET_LEN = 26;
const CODE_RE = new RegExp(`^${PAIRING_PREFIX}-(\\d{4,5})-([${B32}]{${SECRET_LEN}})$`);

export interface Pairing {
  readonly port: number;
  readonly secret: string;
}

export function formatPairing(p: Pairing): string {
  return `${PAIRING_PREFIX}-${p.port}-${p.secret}`;
}

/** Accepts the code with surrounding spaces, lower case and Persian digits (typed in the follower popup). */
export function parsePairing(raw: string): Pairing | null {
  const s = (raw ?? "")
    .replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
    .replace(/[\s\u200c\u200f\u200e]+/g, "")
    .toUpperCase();
  const m = CODE_RE.exec(s);
  if (!m) return null;
  const port = Number(m[1]);
  if (!(port >= 1024 && port <= 65535)) return null;
  return { port, secret: m[2] as string };
}

/** Random base32 string of `len` chars from a CSPRNG (`rand` fills a Uint8Array). */
export function randomB32(len: number, rand: (a: Uint8Array) => Uint8Array = (a) => (globalThis as { crypto: { getRandomValues: (x: Uint8Array) => Uint8Array } }).crypto.getRandomValues(a)): string {
  const bytes = rand(new Uint8Array(len));
  // 256 % 32 === 0 ⇒ no modulo bias.
  return Array.from(bytes, (b) => B32[b % 32]).join("");
}

export const newSecret = (): string => randomB32(SECRET_LEN);
export const newNonce = (): string => randomB32(22);

/** The only URL a pairing can produce: loopback, never a hostname. */
export function relayUrl(p: Pairing): string {
  return `ws://127.0.0.1:${p.port}/copier`;
}

export const clientProof = (secret: string, role: CopierRole, nonce: string, cnonce: string): Promise<string> => hmacHex(secret, `auth|${role}|${nonce}|${cnonce}|${COPIER_PROTOCOL}`);
export const relayProof = (secret: string, role: CopierRole, nonce: string, cnonce: string): Promise<string> => hmacHex(secret, `relay|${role}|${cnonce}|${nonce}|${COPIER_PROTOCOL}`);

export async function checkClientProof(secret: string, role: CopierRole, nonce: string, cnonce: string, proof: string): Promise<boolean> {
  return typeof proof === "string" && safeEqual(await clientProof(secret, role, nonce, cnonce), proof);
}
export async function checkRelayProof(secret: string, role: CopierRole, nonce: string, cnonce: string, proof: string): Promise<boolean> {
  return typeof proof === "string" && safeEqual(await relayProof(secret, role, nonce, cnonce), proof);
}

/** Relay ⇄ client control frames (JSON text frames). */
export type RelayFrame =
  | { readonly t: "challenge"; readonly proto: typeof COPIER_PROTOCOL; readonly nonce: string }
  | { readonly t: "auth"; readonly role: CopierRole; readonly cnonce: string; readonly proof: string }
  | { readonly t: "ok"; readonly proof: string; readonly peer: boolean }
  | { readonly t: "peer"; readonly connected: boolean; readonly role: CopierRole }
  | { readonly t: "msg"; readonly env: unknown; readonly relayInMs?: number; readonly relayOutMs?: number }
  | { readonly t: "ping"; readonly ms: number }
  | { readonly t: "pong"; readonly ms: number; readonly relayMs: number }
  | { readonly t: "error"; readonly code: string; readonly eventId?: string; readonly kind?: string };

export function parseFrame(text: unknown): RelayFrame | null {
  if (typeof text !== "string" || text.length > 16_384) return null;
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof j !== "object" || j === null) return null;
  const f = j as Record<string, unknown>;
  switch (f["t"]) {
    case "challenge":
      return f["proto"] === COPIER_PROTOCOL && typeof f["nonce"] === "string" ? (f as unknown as RelayFrame) : null;
    case "auth":
      return (f["role"] === "LEADER" || f["role"] === "FOLLOWER") && typeof f["cnonce"] === "string" && typeof f["proof"] === "string" ? (f as unknown as RelayFrame) : null;
    case "ok":
      return typeof f["proof"] === "string" && typeof f["peer"] === "boolean" ? (f as unknown as RelayFrame) : null;
    case "peer":
      return typeof f["connected"] === "boolean" && (f["role"] === "LEADER" || f["role"] === "FOLLOWER") ? (f as unknown as RelayFrame) : null;
    case "msg":
      return "env" in f ? (f as unknown as RelayFrame) : null;
    case "ping":
      return typeof f["ms"] === "number" ? (f as unknown as RelayFrame) : null;
    case "pong":
      return typeof f["ms"] === "number" && typeof f["relayMs"] === "number" ? (f as unknown as RelayFrame) : null;
    case "error":
      return typeof f["code"] === "string" ? (f as unknown as RelayFrame) : null;
    default:
      return null;
  }
}
