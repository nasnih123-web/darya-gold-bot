/**
 * TRADE COPIER local relay — transport-independent core (1.3.0-dev).
 *
 * Forwards signed copier envelopes between exactly one LEADER and one FOLLOWER connection on the SAME PC.
 * It never talks to the internet, never touches DaryaGold and never decides anything about trades.
 *
 * Rules:
 *  - Browser connections from WEB PAGES are refused by Origin (a site cannot reach the relay through
 *    the user's browser): only chrome-extension:// / extension:// origins, or no Origin (local CLI tests).
 *  - Each connection must answer the challenge with an HMAC proof of the pairing secret within 5 s,
 *    and gets a proof back (mutual). Unauthenticated frames are dropped and the socket closed.
 *  - A new authenticated connection for a role replaces the old one (an MV3 service worker that restarted).
 *  - Every forwarded envelope is re-verified here (shape + MAC + sender role); the relay stamps
 *    relayInMs (receipt) and relayOutMs (just before send) OUTSIDE the signed envelope for latency logs.
 *  - No peer ⇒ the sender gets {t:"error",code:"NO_PEER"} (nothing is queued: a late copy is worse than none).
 */
import { COPIER_PROTOCOL, canonical, hmacHex, isEnvelopeShape, safeEqual, type CopierRole } from "../../src/core/copier/protocol";
import { checkClientProof, newNonce, parseFrame, relayProof, type RelayFrame } from "../../src/core/copier/pairing";

export interface RelaySocket {
  send(text: string): void;
  close(code: number, reason: string): void;
}

export interface RelayLogLine {
  readonly ev: string;
  readonly role?: CopierRole;
  readonly detail?: string;
  readonly eventId?: string;
  readonly kind?: string;
  readonly relayInMs?: number;
  readonly relayOutMs?: number;
  readonly senderSentMs?: number;
}

export interface RelayDeps {
  readonly secret: string;
  readonly now: () => number;
  readonly log: (l: RelayLogLine) => void;
  readonly setTimer: (fn: () => void, ms: number) => unknown;
  readonly clearTimer: (h: unknown) => void;
  readonly authTimeoutMs?: number;
}

export function originAllowed(origin: string | undefined | null): boolean {
  if (origin === undefined || origin === null || origin === "") return true;
  return /^(chrome-extension|extension):\/\/[a-p]{32}$/.test(origin);
}

interface Conn {
  readonly sock: RelaySocket;
  readonly nonce: string;
  role: CopierRole | null;
  authed: boolean;
  timer: unknown;
  /** Frames of one connection are handled strictly in order (MAC checks are async). */
  chain: Promise<void>;
}

export class RelayHub {
  private readonly peers: Partial<Record<CopierRole, Conn>> = {};
  forwarded = 0;

  constructor(private readonly d: RelayDeps) {}

  /** Call on every new socket. Returns the message/close handlers for that socket. */
  accept(sock: RelaySocket, origin?: string | null): { onMessage: (text: string) => Promise<void>; onClose: () => void } {
    if (!originAllowed(origin)) {
      this.d.log({ ev: "REFUSED_ORIGIN", detail: String(origin).slice(0, 80) });
      sock.close(4003, "origin");
      return { onMessage: async () => undefined, onClose: () => undefined };
    }
    const c: Conn = { sock, nonce: newNonce(), role: null, authed: false, timer: null, chain: Promise.resolve() };
    c.timer = this.d.setTimer(() => {
      if (!c.authed) {
        this.d.log({ ev: "AUTH_TIMEOUT" });
        sock.close(4001, "auth timeout");
      }
    }, this.d.authTimeoutMs ?? 5_000);
    this.send(c, { t: "challenge", proto: COPIER_PROTOCOL, nonce: c.nonce });
    return {
      onMessage: (text) => {
        c.chain = c.chain.then(() => this.onMessage(c, text)).catch(() => undefined);
        return c.chain;
      },
      onClose: () => this.onClose(c),
    };
  }

  connected(role: CopierRole): boolean {
    return this.peers[role]?.authed === true;
  }

  private send(c: Conn, f: RelayFrame): void {
    try {
      c.sock.send(JSON.stringify(f));
    } catch {
      /* socket gone */
    }
  }

  private other(role: CopierRole): CopierRole {
    return role === "LEADER" ? "FOLLOWER" : "LEADER";
  }

  private async onMessage(c: Conn, text: string): Promise<void> {
    const f = parseFrame(text);
    if (!f) {
      this.d.log({ ev: "BAD_FRAME", ...(c.role ? { role: c.role } : {}) });
      if (!c.authed) c.sock.close(4002, "bad frame");
      return;
    }
    if (!c.authed) {
      if (f.t !== "auth") {
        c.sock.close(4002, "auth first");
        return;
      }
      const ok = await checkClientProof(this.d.secret, f.role, c.nonce, f.cnonce, f.proof);
      if (!ok) {
        this.d.log({ ev: "AUTH_FAILED", role: f.role });
        c.sock.close(4004, "auth failed");
        return;
      }
      this.d.clearTimer(c.timer);
      c.authed = true;
      c.role = f.role;
      const old = this.peers[f.role];
      if (old && old !== c) {
        this.d.log({ ev: "REPLACED", role: f.role });
        old.authed = false;
        old.sock.close(4010, "replaced");
      }
      this.peers[f.role] = c;
      const peer = this.peers[this.other(f.role)];
      this.send(c, { t: "ok", proof: await relayProof(this.d.secret, f.role, c.nonce, f.cnonce), peer: peer?.authed === true });
      if (peer?.authed) this.send(peer, { t: "peer", connected: true, role: f.role });
      this.d.log({ ev: "AUTH_OK", role: f.role });
      return;
    }
    const role = c.role as CopierRole;
    if (f.t === "ping") {
      this.send(c, { t: "pong", ms: f.ms, relayMs: this.d.now() });
      return;
    }
    if (f.t !== "msg") return;
    const relayInMs = this.d.now();
    const env = f.env;
    if (!isEnvelopeShape(env) || env.from !== role) {
      this.d.log({ ev: "DROP_SHAPE", role });
      this.send(c, { t: "error", code: "BAD_ENVELOPE" });
      return;
    }
    const { mac, ...rest } = env;
    if (!safeEqual(await hmacHex(this.d.secret, `env|${canonical(rest)}`), mac)) {
      this.d.log({ ev: "DROP_MAC", role });
      this.send(c, { t: "error", code: "BAD_MAC" });
      return;
    }
    const peer = this.peers[this.other(role)];
    if (!peer?.authed) {
      this.d.log({ ev: "NO_PEER", role, eventId: env.eventId, kind: env.body.kind });
      this.send(c, { t: "error", code: "NO_PEER", eventId: env.eventId, kind: env.body.kind });
      return;
    }
    const relayOutMs = this.d.now();
    this.send(peer, { t: "msg", env, relayInMs, relayOutMs });
    this.forwarded++;
    this.d.log({ ev: "FORWARD", role, eventId: env.eventId, kind: env.body.kind, relayInMs, relayOutMs, senderSentMs: env.sentMs });
  }

  private onClose(c: Conn): void {
    this.d.clearTimer(c.timer);
    if (c.role && this.peers[c.role] === c) {
      if (c.role === "LEADER") delete this.peers.LEADER;
      else delete this.peers.FOLLOWER;
      const peer = this.peers[this.other(c.role)];
      if (peer?.authed) this.send(peer, { t: "peer", connected: false, role: c.role });
      this.d.log({ ev: "CLOSED", role: c.role });
    }
  }
}
