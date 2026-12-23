// 1.3 TRADE COPIER — the local relay over a REAL loopback WebSocket (ws library): pairing/auth, origin policy,
// forwarding with relay timestamps, MAC re-verification, NO_PEER, role replacement. FIXTURE values only.
import WebSocket from "ws";
import { startRelay, type StartedRelay } from "../../copier-relay/src/relay";
import { clientProof, checkRelayProof, newNonce, parsePairing, parseFrame, type RelayFrame } from "../core/copier/pairing";
import { COPIER_PROTOCOL, signEnvelope, type CopierRole, type UnsignedEnvelope } from "../core/copier/protocol";
import type { RelayLogLine } from "../../copier-relay/src/relay-core";

const SECRET = "TEST".repeat(6) + "AB"; // low-entropy TEST value

interface Client {
  ws: WebSocket;
  frames: RelayFrame[];
  closed: Promise<number>;
  next: (pred: (f: RelayFrame) => boolean, ms?: number) => Promise<RelayFrame>;
}

function open(port: number, origin?: string): Client {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/copier`, origin ? { origin } : {});
  const frames: RelayFrame[] = [];
  const waiters: Array<{ pred: (f: RelayFrame) => boolean; res: (f: RelayFrame) => void }> = [];
  ws.on("message", (d) => {
    const f = parseFrame(d.toString());
    if (!f) return;
    frames.push(f);
    for (const w of [...waiters]) if (w.pred(f)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.res(f);
    }
  });
  const closed = new Promise<number>((res) => ws.on("close", (code) => res(code)));
  ws.on("error", () => undefined);
  const next = (pred: (f: RelayFrame) => boolean, ms = 3000) =>
    new Promise<RelayFrame>((res, rej) => {
      const hit = frames.find(pred);
      if (hit) return res(hit);
      const t = setTimeout(() => rej(new Error("timeout")), ms);
      waiters.push({ pred, res: (f) => (clearTimeout(t), res(f)) });
    });
  return { ws, frames, closed, next };
}

async function auth(c: Client, role: CopierRole, secret = SECRET): Promise<RelayFrame> {
  const ch = (await c.next((f) => f.t === "challenge")) as Extract<RelayFrame, { t: "challenge" }>;
  const cnonce = newNonce();
  c.ws.send(JSON.stringify({ t: "auth", role, cnonce, proof: await clientProof(secret, role, ch.nonce, cnonce) }));
  const ok = await c.next((f) => f.t === "ok");
  expect(await checkRelayProof(SECRET, role, ch.nonce, cnonce, (ok as { proof: string }).proof)).toBe(true);
  return ok;
}

const env = (seq: number, over: Partial<UnsignedEnvelope> = {}): UnsignedEnvelope => ({
  proto: COPIER_PROTOCOL,
  session: "S1",
  from: "LEADER",
  seq,
  eventId: `L-${seq}`,
  detectedMs: Date.now(),
  sentMs: Date.now(),
  body: { kind: "BASELINE", leaderOpenAtStart: 0 },
  ...over,
});

describe("local relay (real loopback WebSocket)", () => {
  let r: StartedRelay;
  const logs: RelayLogLine[] = [];
  beforeEach(async () => {
    logs.length = 0;
    r = await startRelay({ secret: SECRET, log: (l) => logs.push(l) });
  });
  afterEach(async () => r.close());

  it("prints a pairing code for its own random port", () => {
    expect(parsePairing(r.code)).toEqual({ port: r.port, secret: SECRET });
    expect(r.port).toBeGreaterThan(1023);
  });

  it("pairs LEADER and FOLLOWER (mutual proof) and forwards a signed envelope with relay timestamps", async () => {
    const L = open(r.port, "chrome-extension://abcdefghijklmnopabcdefghijklmnop");
    const F = open(r.port, "chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba");
    expect(await auth(L, "LEADER")).toMatchObject({ peer: false });
    expect(await auth(F, "FOLLOWER")).toMatchObject({ peer: true });
    await L.next((f) => f.t === "peer" && f.connected);
    const e = await signEnvelope(SECRET, env(1));
    L.ws.send(JSON.stringify({ t: "msg", env: e }));
    const got = (await F.next((f) => f.t === "msg")) as Extract<RelayFrame, { t: "msg" }>;
    expect(got.env).toEqual(e);
    expect(got.relayInMs).toBeGreaterThan(0);
    expect(got.relayOutMs! - got.relayInMs!).toBeGreaterThanOrEqual(0);
    expect(logs.some((l) => l.ev === "FORWARD" && l.eventId === "L-1")).toBe(true);
    L.ws.close();
    F.ws.close();
  });

  it("refuses the wrong secret", async () => {
    const L = open(r.port);
    const ch = (await L.next((f) => f.t === "challenge")) as Extract<RelayFrame, { t: "challenge" }>;
    L.ws.send(JSON.stringify({ t: "auth", role: "LEADER", cnonce: "c", proof: await clientProof("A".repeat(26), "LEADER", ch.nonce, "c") }));
    expect(await L.closed).toBe(4004);
  });

  it("refuses a WEB PAGE origin at the handshake (a site cannot reach the relay through the browser)", async () => {
    const W = open(r.port, "https://evil.example");
    const code = await W.closed;
    expect(code).not.toBe(1000);
    expect(W.frames).toEqual([]);
  });

  it("drops a tampered envelope (MAC) and a role-spoofed one; never forwards", async () => {
    const L = open(r.port);
    const F = open(r.port);
    await auth(L, "LEADER");
    await auth(F, "FOLLOWER");
    const e = await signEnvelope(SECRET, env(1));
    L.ws.send(JSON.stringify({ t: "msg", env: { ...e, seq: 2 } }));
    expect(await L.next((f) => f.t === "error")).toMatchObject({ code: "BAD_MAC" });
    const spoof = await signEnvelope(SECRET, env(3, { from: "FOLLOWER" }));
    L.ws.send(JSON.stringify({ t: "msg", env: spoof }));
    expect(await L.next((f) => f.t === "error" && (f as { code: string }).code === "BAD_ENVELOPE")).toBeTruthy();
    await new Promise((res) => setTimeout(res, 100));
    expect(F.frames.filter((f) => f.t === "msg")).toEqual([]);
    expect(r.hub.forwarded).toBe(0);
    L.ws.close();
    F.ws.close();
  });

  it("NO_PEER when the follower is absent — nothing is queued for later", async () => {
    const L = open(r.port);
    await auth(L, "LEADER");
    L.ws.send(JSON.stringify({ t: "msg", env: await signEnvelope(SECRET, env(1)) }));
    expect(await L.next((f) => f.t === "error")).toMatchObject({ code: "NO_PEER", eventId: "L-1", kind: "BASELINE" });
    const F = open(r.port);
    await auth(F, "FOLLOWER");
    await new Promise((res) => setTimeout(res, 100));
    expect(F.frames.filter((f) => f.t === "msg")).toEqual([]);
    L.ws.close();
    F.ws.close();
  });

  it("a new authenticated connection replaces the old one for the same role", async () => {
    const A = open(r.port);
    await auth(A, "FOLLOWER");
    const B = open(r.port);
    await auth(B, "FOLLOWER");
    expect(await A.closed).toBe(4010);
    expect(r.hub.connected("FOLLOWER")).toBe(true);
    B.ws.close();
  });

  it("answers ping with the relay clock", async () => {
    const L = open(r.port);
    await auth(L, "LEADER");
    L.ws.send(JSON.stringify({ t: "ping", ms: 123 }));
    expect(await L.next((f) => f.t === "pong")).toMatchObject({ ms: 123 });
    L.ws.close();
  });
});
