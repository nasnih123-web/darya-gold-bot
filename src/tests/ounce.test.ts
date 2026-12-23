// Ounce source tests. Payloads below are FIXTURE copies shaped like the real gold-api.com response.
import {
  classifyFreshness,
  DEFAULT_OUNCE_CONFIG,
  EMPTY_OUNCE_STATE,
  OunceFetcher,
  parseGoldApiPayload,
  parseIsoTimestamp,
  type FetchJson,
  type OunceFetchState,
  type OunceStateStore,
} from "../core/market-data/ounce";

const T0 = Date.parse("2026-12-23T00:02:40Z");
const FIXTURE_PAYLOAD = {
  currency: "USD",
  currencySymbol: "$",
  exchangeRate: 1.0,
  name: "Gold",
  price: 3607.02002,
  symbol: "XAU",
  updatedAt: "2026-12-23T00:02:37Z",
  updatedAtReadable: "a few seconds ago",
};

class MemStore implements OunceStateStore {
  state: OunceFetchState = EMPTY_OUNCE_STATE;
  async load() {
    return this.state;
  }
  async save(s: OunceFetchState) {
    this.state = s;
  }
}

describe("parseIsoTimestamp", () => {
  it("accepts ISO-8601 with Z or offset", () => {
    expect(parseIsoTimestamp("2026-12-23T00:02:37Z")).toBe(Date.parse("2026-12-23T00:02:37Z"));
    expect(parseIsoTimestamp("2026-12-23T03:32:37+03:30")).toBe(Date.parse("2026-12-23T00:02:37Z"));
  });
  it.each(["Wed 2026-12-23 3:33 AM (UTC+03:30)", "2026-12-23", "a few seconds ago", 1735000000, null, "2026-12-23T00:02:37"])(
    "rejects %s",
    (v) => expect(parseIsoTimestamp(v)).toBeNull(),
  );
});

describe("parseGoldApiPayload", () => {
  it("reads the real updatedAt, keeps receive time separate", () => {
    const r = parseGoldApiPayload(FIXTURE_PAYLOAD, T0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.price).toBeCloseTo(3607.02002);
    expect(r.quote.updatedAtUtcMs).toBe(Date.parse("2026-12-23T00:02:37Z"));
    expect(r.quote.receivedAtUtcMs).toBe(T0);
    expect(r.quote.updatedAtUtcMs).not.toBe(r.quote.receivedAtUtcMs);
  });
  it("missing/invalid updatedAt yields null (not the receive time)", () => {
    const r = parseGoldApiPayload({ ...FIXTURE_PAYLOAD, updatedAt: undefined }, T0);
    expect(r.ok && r.quote.updatedAtUtcMs).toBeNull();
  });
  it.each([
    [{ ...FIXTURE_PAYLOAD, price: "3607" }],
    [{ ...FIXTURE_PAYLOAD, price: -1 }],
    [{ ...FIXTURE_PAYLOAD, price: 99 }],
    [{ ...FIXTURE_PAYLOAD, symbol: "XAG" }],
    [{ ...FIXTURE_PAYLOAD, currency: "EUR" }],
    [null],
    ["text"],
  ])("rejects bad payload %#", (p) => expect(parseGoldApiPayload(p, T0).ok).toBe(false));
});

describe("classifyFreshness", () => {
  const pub = Date.parse("2026-12-23T00:02:37Z");
  it("uses publication time", () => {
    expect(classifyFreshness({ updatedAtUtcMs: pub }, pub + 10_000)).toBe("FRESH");
    expect(classifyFreshness({ updatedAtUtcMs: pub }, pub + 60_000)).toBe("AGING");
    expect(classifyFreshness({ updatedAtUtcMs: pub }, pub + 91_000)).toBe("STALE");
    expect(classifyFreshness({ updatedAtUtcMs: pub }, pub - 60_000)).toBe("FUTURE");
    expect(classifyFreshness({ updatedAtUtcMs: null }, pub)).toBe("UNKNOWN");
    expect(classifyFreshness(null, pub)).toBe("UNKNOWN");
  });
});

describe("OunceFetcher (cache, rate limit, backoff, restart safety)", () => {
  function setup(responses: Array<{ status: number; json: unknown } | Error>) {
    let t = T0;
    const calls: string[] = [];
    const fetchJson: FetchJson = async (url) => {
      calls.push(url);
      const r = responses.shift();
      if (!r) throw new Error("no more fixture responses");
      if (r instanceof Error) throw r;
      return r;
    };
    const store = new MemStore();
    const f = new OunceFetcher(fetchJson, store, () => t);
    return { f, store, calls, advance: (ms: number) => (t += ms), now: () => t };
  }

  it("serves from cache within the min request interval", async () => {
    const s = setup([{ status: 200, json: FIXTURE_PAYLOAD }]);
    const a = await s.f.get();
    expect(a.fromCache).toBe(false);
    expect(a.newObservation).toBe(true);
    s.advance(5_000);
    const b = await s.f.get();
    expect(b.fromCache).toBe(true);
    expect(s.calls.length).toBe(1);
  });

  it("concurrent callers share one request", async () => {
    const s = setup([{ status: 200, json: FIXTURE_PAYLOAD }]);
    await Promise.all([s.f.get(), s.f.get(), s.f.get()]);
    expect(s.calls.length).toBe(1);
  });

  it("same updatedAt and price is not a new observation", async () => {
    const s = setup([
      { status: 200, json: FIXTURE_PAYLOAD },
      { status: 200, json: FIXTURE_PAYLOAD },
    ]);
    await s.f.get();
    s.advance(DEFAULT_OUNCE_CONFIG.minRequestIntervalMs);
    const b = await s.f.get();
    expect(b.fromCache).toBe(false);
    expect(b.newObservation).toBe(false);
    expect(b.quote?.receivedAtUtcMs).toBe(T0); // old label kept, not relabelled as new
  });

  it("errors back off exponentially and keep the last quote aging to STALE", async () => {
    const s = setup([{ status: 200, json: FIXTURE_PAYLOAD }, { status: 500, json: null }, new Error("network down")]);
    await s.f.get();
    s.advance(20_000);
    const e1 = await s.f.get();
    expect(e1.lastError).toBe("HTTP 500");
    expect(e1.backoffUntilUtcMs).toBe(s.now() + 30_000);
    s.advance(10_000);
    await s.f.get(); // inside backoff → no request
    expect(s.calls.length).toBe(2);
    s.advance(25_000);
    const e2 = await s.f.get();
    expect(e2.lastError).toBe("network down");
    expect(e2.backoffUntilUtcMs).toBe(s.now() + 60_000);
    s.advance(60_000);
    expect((await s.f.get()).freshness).toBe("STALE");
  });

  it("HTTP 429 is treated as an error with backoff", async () => {
    const s = setup([{ status: 429, json: null }]);
    const r = await s.f.get();
    expect(r.lastError).toMatch(/429/);
    expect(r.quote).toBeNull();
    expect(r.freshness).toBe("UNKNOWN");
  });

  it("rate limit survives a service-worker restart (state in the store)", async () => {
    const s = setup([{ status: 200, json: FIXTURE_PAYLOAD }]);
    await s.f.get();
    // New fetcher instance on the same store simulates a restarted service worker.
    let calls = 0;
    const f2 = new OunceFetcher(async () => ((calls += 1), { status: 200, json: FIXTURE_PAYLOAD }), s.store, () => s.now() + 3_000);
    const r = await f2.get();
    expect(calls).toBe(0);
    expect(r.fromCache).toBe(true);
    expect(r.quote?.price).toBeCloseTo(3607.02002);
  });
});
