// 1.3 TRADE COPIER — protocol (canonical JSON, HMAC envelopes, replay/stale rules) and pairing codes.
import { canonical, COPIER_PROTOCOL, signEnvelope, verifyEnvelope, isEnvelopeShape, type UnsignedEnvelope } from "../core/copier/protocol";
import { checkClientProof, checkRelayProof, clientProof, formatPairing, newSecret, parseFrame, parsePairing, relayProof, relayUrl, SECRET_LEN } from "../core/copier/pairing";

const SECRET = "TEST".repeat(6) + "AB"; // low-entropy TEST value, not a secret
const base = (over: Partial<UnsignedEnvelope> = {}): UnsignedEnvelope => ({
  proto: COPIER_PROTOCOL,
  session: "S1",
  from: "LEADER",
  seq: 1,
  eventId: "L-1",
  detectedMs: 1_000_000,
  sentMs: 1_000_001,
  body: { kind: "OPEN", leaderTradeId: "T1", facts: { side: "BUY", volume: 2, price: 52700, tp: 52800, sl: 52600 }, leaderOrderTab: "QUICK", leaderPortfolioType: "UNIT", blockedIncreased: true },
  ...over,
});

describe("canonical JSON", () => {
  it("sorts keys at every depth and drops undefined", () => {
    expect(canonical({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: undefined } })).toBe('{"a":{"d":[1,{"y":2,"z":1}]},"b":1}');
  });
  it("refuses non-finite numbers", () => expect(() => canonical({ x: NaN })).toThrow());
});

describe("envelope sign / verify", () => {
  it("round-trips and survives JSON serialization", async () => {
    const e = await signEnvelope(SECRET, base());
    const wire = JSON.parse(JSON.stringify(e)) as unknown;
    expect(isEnvelopeShape(wire)).toBe(true);
    const v = await verifyEnvelope(SECRET, wire, { session: "S1", from: "LEADER", lastSeq: 0, nowMs: 1_000_050 });
    expect(v.ok).toBe(true);
  });
  it("rejects a tampered volume (MAC)", async () => {
    const e = await signEnvelope(SECRET, base());
    const t = JSON.parse(JSON.stringify(e)) as { body: { facts: { volume: number } } };
    t.body.facts.volume = 20;
    const v = await verifyEnvelope(SECRET, t, { session: "S1", from: "LEADER", lastSeq: 0, nowMs: 1_000_050 });
    expect(v).toMatchObject({ ok: false, code: "MAC" });
  });
  it("rejects the wrong secret, session, role, a replay and a stale event", async () => {
    const e = await signEnvelope(SECRET, base({ seq: 5 }));
    const now = 1_000_050;
    expect(await verifyEnvelope("AAAAAAAAAAAAAAAAAAAAAAAAAA", e, { session: "S1", from: "LEADER", lastSeq: 0, nowMs: now })).toMatchObject({ code: "MAC" });
    expect(await verifyEnvelope(SECRET, e, { session: "S2", from: "LEADER", lastSeq: 0, nowMs: now })).toMatchObject({ code: "SESSION" });
    expect(await verifyEnvelope(SECRET, e, { session: "S1", from: "FOLLOWER", lastSeq: 0, nowMs: now })).toMatchObject({ code: "ROLE" });
    expect(await verifyEnvelope(SECRET, e, { session: "S1", from: "LEADER", lastSeq: 5, nowMs: now })).toMatchObject({ code: "REPLAY" });
    expect(await verifyEnvelope(SECRET, e, { session: "S1", from: "LEADER", lastSeq: 0, nowMs: 1_000_000 + 5_001 })).toMatchObject({ code: "STALE" });
    expect(await verifyEnvelope(SECRET, e, { session: "S1", from: "LEADER", lastSeq: 0, nowMs: 1_000_000 - 5_000 })).toMatchObject({ code: "FUTURE" });
  });
  it("rejects malformed bodies (negative volume, unknown kind)", async () => {
    const bad = await signEnvelope(SECRET, base({ body: { kind: "OPEN", leaderTradeId: "T1", facts: { side: "BUY", volume: -1, price: null, tp: null, sl: null }, leaderOrderTab: "QUICK", leaderPortfolioType: "UNIT", blockedIncreased: null } }));
    expect(isEnvelopeShape(bad)).toBe(false);
    expect(isEnvelopeShape({ ...bad, body: { kind: "WITHDRAW" } })).toBe(false);
  });
});

describe("pairing code", () => {
  it("format/parse round trip; tolerant of spaces, case and Persian digits", () => {
    const p = { port: 51873, secret: SECRET };
    const code = formatPairing(p);
    expect(code).toBe(`DGC1-51873-${SECRET}`);
    expect(parsePairing(code)).toEqual(p);
    expect(parsePairing(` dgc1-۵۱۸۷۳-${SECRET.toLowerCase()} `)).toEqual(p);
  });
  it("refuses other formats, privileged ports and ambiguous letters", () => {
    expect(parsePairing("DGC1-80-" + SECRET)).toBeNull();
    expect(parsePairing("DGC1-51873-" + SECRET.slice(1))).toBeNull();
    expect(parsePairing("DGC1-51873-" + "O".repeat(26))).toBeNull();
    expect(parsePairing("DGC1-example.com-" + SECRET)).toBeNull();
  });
  it("relay URL is loopback only", () => expect(relayUrl({ port: 51873, secret: SECRET })).toBe("ws://127.0.0.1:51873/copier"));
  it("new secrets are 26 chars of the unambiguous alphabet and differ", () => {
    const a = newSecret();
    const b = newSecret();
    expect(a).toMatch(new RegExp(`^[A-HJ-NP-Z2-9]{${SECRET_LEN}}$`));
    expect(a).not.toBe(b);
  });
  it("mutual challenge proofs: role- and nonce-bound", async () => {
    const pr = await clientProof(SECRET, "LEADER", "n1", "c1");
    expect(await checkClientProof(SECRET, "LEADER", "n1", "c1", pr)).toBe(true);
    expect(await checkClientProof(SECRET, "FOLLOWER", "n1", "c1", pr)).toBe(false);
    expect(await checkClientProof(SECRET, "LEADER", "n2", "c1", pr)).toBe(false);
    const rp = await relayProof(SECRET, "LEADER", "n1", "c1");
    expect(rp).not.toBe(pr);
    expect(await checkRelayProof(SECRET, "LEADER", "n1", "c1", rp)).toBe(true);
    expect(await checkRelayProof("AAAAAAAAAAAAAAAAAAAAAAAAAA", "LEADER", "n1", "c1", rp)).toBe(false);
  });
  it("frame parser rejects junk and oversize", () => {
    expect(parseFrame("{")).toBeNull();
    expect(parseFrame(JSON.stringify({ t: "auth", role: "ADMIN", cnonce: "x", proof: "y" }))).toBeNull();
    expect(parseFrame("x".repeat(20_000))).toBeNull();
    expect(parseFrame(JSON.stringify({ t: "ping", ms: 1 }))).toEqual({ t: "ping", ms: 1 });
  });
});
