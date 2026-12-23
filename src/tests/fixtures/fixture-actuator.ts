/**
 * FIXTURE test double for the PageActuator boundary. It NEVER touches a DOM: it only mutates a
 * plain FIXTURE account model, imitating what the page MIGHT show after a request, so the state
 * machine can be tested against every page outcome (opened, phantom, mismatch, partial close…).
 * Not shipped (src/tests is excluded from the bundle and from the safety scan's production set).
 */
import type { ActuationResult, CloseRequest, EntryRequest, PageActuator } from "../../core/execution/actuator";
import type { PageSnapshot } from "../../core/execution/gate";

export class FixtureAccount {
  totalBalance: number | null = 999_000_000;
  portfolioValue: number | null = 100_000_000;
  blockedAmount: number | null = 0;
  margin: number | null = 2_300_000;
  price: number | null = 52_700;
  pageVolume: number | null = 2;
  spread: number | null = 3;
  lineValue: number | null = 23_000;
  ounce: PageSnapshot["ounceFreshness"] = "FRESH";
  demo = true;
  hostOk = true;
  pathOk = true;
  closeButtonEnabled = false;
  lastPriceAt: number;
  constructor(private readonly now: () => number) {
    this.lastPriceAt = now();
  }
  snap(): PageSnapshot {
    return {
      atUtcMs: this.now(),
      hostOk: this.hostOk,
      pathOk: this.pathOk,
      demoVerified: this.demo,
      priceStatus: this.price === null ? "DASH" : "OK",
      price: this.price,
      msSincePriceSeen: this.now() - this.lastPriceAt,
      totalBalance: this.totalBalance,
      portfolioValue: this.portfolioValue,
      blockedAmount: this.blockedAmount,
      margin: this.margin,
      pageVolume: this.pageVolume,
      displayedSpreadLines: this.spread,
      lineValue: this.lineValue,
      ounceFreshness: this.ounce,
    portfolioType: "UNIT",
    orderTab: "QUICK",
      closeButtonEnabled: this.closeButtonEnabled,
    };
  }
}

export type EntryMode = "OPENS" | "NO_EFFECT" | "NOT_SENT" | "UNKNOWN" | "THROWS" | "OPENS_WRONG" | "OPENS_LATE";
export type CloseMode = "CLOSES" | "PARTIAL" | "NO_EFFECT" | "NOT_SENT" | "UNKNOWN";

export class FixtureActuator implements PageActuator {
  readonly id = "fixture-test-double";
  readonly canAct = true;
  entryMode: EntryMode = "OPENS";
  closeMode: CloseMode = "CLOSES";
  /** PnL the fixture "page" applies to the portfolio when it closes. */
  closePnl = 0;
  entries: EntryRequest[] = [];
  closes: CloseRequest[] = [];
  /** Hook to inspect persisted state at the exact moment of actuation (write-ahead check). */
  onCall: (() => void) | null = null;
  constructor(private readonly acc: FixtureAccount) {}

  async requestEntry(r: EntryRequest): Promise<ActuationResult> {
    this.onCall?.();
    this.entries.push(r);
    const inc = r.volume * (this.acc.margin ?? 0);
    switch (this.entryMode) {
      case "OPENS":
        this.acc.blockedAmount = (this.acc.blockedAmount ?? 0) + inc;
        this.acc.closeButtonEnabled = true;
        return { status: "SENT", detail: "fixture" };
      case "OPENS_LATE":
        return { status: "SENT", detail: "fixture (page updates later)" };
      case "OPENS_WRONG":
        this.acc.blockedAmount = (this.acc.blockedAmount ?? 0) + inc / 2;
        return { status: "SENT", detail: "fixture" };
      case "NO_EFFECT":
        this.acc.closeButtonEnabled = true; // a toast / enabled button is NOT a confirmation
        this.acc.portfolioValue = (this.acc.portfolioValue ?? 0) - 10_000;
        return { status: "SENT", detail: "fixture" };
      case "NOT_SENT":
        return { status: "NOT_SENT", detail: "fixture" };
      case "UNKNOWN":
        return { status: "UNKNOWN", detail: "fixture" };
      case "THROWS":
        throw new Error("fixture failure");
    }
  }

  async requestClose(r: CloseRequest): Promise<ActuationResult> {
    this.onCall?.();
    this.closes.push(r);
    switch (this.closeMode) {
      case "CLOSES":
        this.acc.blockedAmount = 0;
        this.acc.portfolioValue = (this.acc.portfolioValue ?? 0) + this.closePnl;
        if (this.acc.totalBalance !== null) this.acc.totalBalance += this.closePnl;
        this.acc.closeButtonEnabled = false;
        return { status: "SENT", detail: "fixture" };
      case "PARTIAL":
        this.acc.blockedAmount = (this.acc.blockedAmount ?? 0) / 2;
        return { status: "SENT", detail: "fixture" };
      case "NO_EFFECT":
        return { status: "SENT", detail: "fixture" };
      case "NOT_SENT":
        return { status: "NOT_SENT", detail: "fixture" };
      case "UNKNOWN":
        return { status: "UNKNOWN", detail: "fixture" };
    }
  }
}
