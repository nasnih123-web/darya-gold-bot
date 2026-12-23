// Unit tests for pure core modules. All literal market values here are FIXTURE data.
import { parseDisplayedNumber } from "../core/market-data/parse";
import { ChangeDeduper, Throttle, type Scheduler } from "../core/market-data/dedupe";
import { checkUrl } from "../extension/content/url-guard";
import { evaluateHalt, type HaltInputs } from "../core/risk/halt";
import { transition, restoreState } from "../core/execution/state";
import { executablePnlToman, linesToToman } from "../core/accounting/pnl";

describe("parseDisplayedNumber", () => {
  it.each([
    ["۵۲٬۷۳۷", 52737],
    ["52,737", 52737],
    ["٥٢٬٧٣٧", 52737],
    ["۱٬۰۰۰٬۰۰۰ تومان", 1000000],
    ["۵۲٫۵", 52.5],
    ["  ۹۹۹ ۰۰۰ ۰۰۰ ", 999000000],
    ["-۱۵۰٬۰۰۰", -150000],
    ["مظنه: ۵۲۷۳۷", 52737],
  ])("parses %s", (text, expected) => {
    expect(parseDisplayedNumber(text)).toEqual({ ok: true, value: expected });
  });

  it.each([
    ["—", "DASH"],
    ["-", "DASH"],
    ["- - -", "DASH"],
    ["", "EMPTY"],
    [null, "EMPTY"],
    ["در حال بارگذاری", "NO_NUMBER"],
    ["52,737 / 52,749", "MULTIPLE_NUMBERS"],
    ["۵۲٬۷۳", "MULTIPLE_NUMBERS"],
  ] as const)("rejects %s as %s", (text, reason) => {
    expect(parseDisplayedNumber(text)).toEqual({ ok: false, reason });
  });
});

describe("ChangeDeduper", () => {
  it("records only changes and keeps a sequence", () => {
    const d = new ChangeDeduper<number>();
    expect(d.offer(100)).toBe(1);
    expect(d.offer(100)).toBeNull();
    expect(d.offer(100)).toBeNull();
    expect(d.offer(101)).toBe(2);
    expect(d.offer(100)).toBe(3);
  });
  it("restore prevents double counting after reload; reset forces next value", () => {
    const d = new ChangeDeduper<number>();
    d.restore(200, 7);
    expect(d.offer(200)).toBeNull();
    d.reset();
    expect(d.offer(200)).toBe(8);
  });
});

class FakeScheduler implements Scheduler {
  t = 0;
  private q: { at: number; fn: () => void; id: number }[] = [];
  private id = 0;
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    this.id += 1;
    this.q.push({ at: this.t + ms, fn, id: this.id });
    return this.id;
  };
  clearTimeout = (h: unknown) => {
    this.q = this.q.filter((x) => x.id !== h);
  };
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      this.q.sort((a, b) => a.at - b.at);
      const next = this.q[0];
      if (!next || next.at > end) break;
      this.q.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = end;
  }
}

describe("Throttle", () => {
  it("coalesces a burst into one trailing run and respects the min interval", () => {
    const s = new FakeScheduler();
    let n = 0;
    const th = new Throttle(() => (n += 1), 250, s);
    for (let i = 0; i < 50; i++) th.trigger();
    s.advance(0);
    expect(n).toBe(1);
    for (let i = 0; i < 50; i++) th.trigger();
    s.advance(100);
    expect(n).toBe(1);
    s.advance(200);
    expect(n).toBe(2);
  });
});

describe("checkUrl (exact domain/path guard)", () => {
  it.each([
    "https://daryagold.com/market/demo/mazaneh",
    "https://daryagold.com/market/demo/mazaneh/",
    "https://daryagold.com/market/demo/mazaneh?x=1#y",
  ])("allows %s", (u) => expect(checkUrl(u).ok).toBe(true));

  it.each([
    ["http://daryagold.com/market/demo/mazaneh", "PROTOCOL"],
    ["https://www.daryagold.com/market/demo/mazaneh", "HOST"],
    ["https://evil.daryagold.com/market/demo/mazaneh", "HOST"],
    ["https://daryagold.com.evil.com/market/demo/mazaneh", "HOST"],
    ["https://daryagold.com@evil.com/market/demo/mazaneh", "CREDENTIALS"],
    ["https://user:pw@daryagold.com/market/demo/mazaneh", "CREDENTIALS"],
    ["https://daryagold.com:8443/market/demo/mazaneh", "PORT"],
    ["https://daryagold.com/market/mazaneh", "PATH"],
    ["https://daryagold.com/market/real/mazaneh", "PATH"],
    ["https://daryagold.com/market/demo/mazaneh/extra", "PATH"],
    ["https://daryagold.com/market/demo/Mazaneh", "PATH"],
    ["https://daryagold.com/market/demo/mazaneh//", "PATH"],
    ["https://daryagold.com/", "PATH"],
    ["not a url", "UNPARSEABLE"],
  ])("rejects %s (%s)", (u, reason) => expect(checkUrl(u)).toEqual({ ok: false, reason }));
});

const okInputs: HaltInputs = {
  urlOk: true,
  demoVerified: true,
  priceStatus: "OK",
  accountStatuses: ["OK", "OK", "OK"],
  ounceFreshness: "FRESH",
  msSincePriceSeen: 1000,
  priceSilenceLimitMs: 120_000,
  storageOk: true,
  emergencyStop: false,
};

describe("evaluateHalt", () => {
  it("no reasons when everything is valid", () => expect(evaluateHalt(okInputs)).toEqual([]));
  it("dash price halts", () => expect(evaluateHalt({ ...okInputs, priceStatus: "DASH" })).toContain("PRICE_DASH"));
  it("stale ounce halts", () => expect(evaluateHalt({ ...okInputs, ounceFreshness: "STALE" })).toContain("OUNCE_STALE"));
  it("unknown ounce time halts", () => expect(evaluateHalt({ ...okInputs, ounceFreshness: "UNKNOWN" })).toContain("OUNCE_UNKNOWN_TIME"));
  it("unverified demo halts", () => expect(evaluateHalt({ ...okInputs, demoVerified: false })).toContain("DEMO_NOT_VERIFIED"));
  it("wrong route halts", () => expect(evaluateHalt({ ...okInputs, urlOk: false })).toContain("URL_NOT_ALLOWED"));
  it("unreadable account halts", () => {
    expect(evaluateHalt({ ...okInputs, accountStatuses: ["OK", "MISSING", "OK"] })).toContain("ACCOUNT_UNREADABLE");
    expect(evaluateHalt({ ...okInputs, accountStatuses: [] })).toContain("ACCOUNT_UNREADABLE");
  });
  it("silent price feed halts", () => {
    expect(evaluateHalt({ ...okInputs, msSincePriceSeen: 200_000 })).toContain("PRICE_FEED_SILENT");
    expect(evaluateHalt({ ...okInputs, msSincePriceSeen: null })).toContain("PRICE_FEED_SILENT");
  });
  it("storage error and emergency stop halt", () => {
    expect(evaluateHalt({ ...okInputs, storageOk: false })).toContain("STORAGE_ERROR");
    expect(evaluateHalt({ ...okInputs, emergencyStop: true })).toContain("EMERGENCY_STOP");
  });
});

describe("Phase-1 state machine", () => {
  it("only read-only states are reachable", () => {
    expect(transition("STOPPED", "COLLECTING").ok).toBe(true);
    expect(transition("COLLECTING", "HALTED").ok).toBe(true);
    expect(transition("STOPPED", "HALTED").ok).toBe(false);
    for (const s of ["DRY_RUN", "ARMED_DEMO", "ENTRY_PENDING", "OPEN", "CLOSE_PENDING"] as const) {
      expect(transition("COLLECTING", s).ok).toBe(false);
    }
  });
  it("restore never resumes COLLECTING blindly and flags unknown states", () => {
    expect(restoreState("COLLECTING")).toEqual({ state: "HALTED", recovered: true });
    expect(restoreState("STOPPED")).toEqual({ state: "STOPPED", recovered: false });
    expect(restoreState("OPEN")).toEqual({ state: "STOPPED", recovered: true });
    expect(restoreState(undefined)).toEqual({ state: "STOPPED", recovered: false });
  });
});

describe("accounting — spec §7.2 samples (FIXTURE: user-reported numbers)", () => {
  const VPL = 23_000; // initial assumption from spec §7, not yet validated against the page
  it.each([
    ["BUY", 52737, 52720, -391_000],
    ["BUY", 52742, 52728, -322_000],
    ["SELL", 52634, 52639, -115_000],
    ["BUY", 52624, 52616, -184_000],
  ] as const)("%s %d→%d equals reported %d on executable-price basis (spread not re-subtracted)", (side, entry, exit, reported) => {
    expect(executablePnlToman({ side, entryExecutable: entry, exitExecutable: exit, volume: 1 }, VPL)).toBe(reported);
  });
  it("12 lines = 276,000 and 4 lines = 92,000 for volume 1; scales with volume", () => {
    expect(linesToToman(12, 1, VPL)).toBe(276_000);
    expect(linesToToman(4, 1, VPL)).toBe(92_000);
    expect(linesToToman(12, 2, VPL)).toBe(552_000);
  });
  it("rejects negative or non-finite inputs", () => {
    expect(() => executablePnlToman({ side: "BUY", entryExecutable: -1, exitExecutable: 1, volume: 1 }, VPL)).toThrow(RangeError);
    expect(() => linesToToman(Number.NaN, 1, VPL)).toThrow(RangeError);
  });
  it.todo("reconcile raw 115,000 vs final 391,000 for sample 1 — DOCUMENTED CONFLICT: origin of the 115,000 raw figure is unknown (see PHASE_0_AUDIT §2.5); no formula is fabricated");
});
