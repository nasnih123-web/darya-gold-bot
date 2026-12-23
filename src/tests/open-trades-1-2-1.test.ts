// 1.2.1 «معاملات باز» rules from the observed headers / empty state, and the extended denylist. FIXTURE HTML only; nothing clicks.
import { JSDOM } from "jsdom";
import { CLOSE_COLUMN, OPEN_TRADES_HEADERS_OBSERVED, fingerprintTradeClose, openTradesEmpty, resolveTradeClose } from "../extension/content/open-trades";
import { denyReason } from "../extension/content/hints";
import { fingerprintControl } from "../extension/content/controls";
import { DARYAGOLD_ADAPTER } from "../sites/daryagold-adapter";
import { FIXTURE_OBSERVED_PAGE, fixtureObservedWithOpenTrade } from "./fixtures/observed-page-2026-12-24";

const URL_ = "https://daryagold.com/market/demo/mazaneh";
const doc = (html = FIXTURE_OBSERVED_PAGE) => new JSDOM(html, { url: URL_ }).window.document;

describe("«معاملات باز» observed structure", () => {
  it("observed header constant ends with «ویرایش | بستن معامله»", () => {
    expect(OPEN_TRADES_HEADERS_OBSERVED.slice(-2)).toEqual(["ویرایش", CLOSE_COLUMN]);
    expect(OPEN_TRADES_HEADERS_OBSERVED).toHaveLength(10);
  });
  it("empty state «شما هیچ معامله بازی ندارید» ⇒ NO_OPEN_ROWS (never a row, never a click target)", () => {
    const d = doc();
    expect(openTradesEmpty(d)).toBe(true);
    const cal = { tag: "BUTTON", text: "بستن", pathInRow: [9, 0], header: [...OPEN_TRADES_HEADERS_OBSERVED], selectorAtPick: "x", pickedAtUtcMs: 1 };
    expect(resolveTradeClose(d, cal, { side: "BUY", volume: 1 })).toMatchObject({ ok: false, status: "NO_OPEN_ROWS" });
  });
  it("with one (ASSUMED) open row: the «بستن» in the «بستن معامله» column is accepted and re-identified", () => {
    const d = doc(fixtureObservedWithOpenTrade("خرید", "۱"));
    expect(openTradesEmpty(d)).toBe(false);
    const r = fingerprintTradeClose(d, d.querySelector(".row-close")!, 7);
    expect(r).toMatchObject({ ok: true, cal: { pathInRow: [9, 0], text: "بستن" } });
    if (!r.ok) return;
    const res = resolveTradeClose(d, r.cal, { side: "BUY", volume: 1 });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.el).toBe(d.querySelector(".row-close"));
    expect(resolveTradeClose(d, r.cal, { side: "SELL", volume: 1 }).ok).toBe(false);
  });
  it("a «بستن» placed in the «ویرایش» column (or any other cell) of the row ⇒ WRONG_COLUMN; «ویرایش» itself ⇒ WRONG_TEXT", () => {
    const d = doc(fixtureObservedWithOpenTrade());
    expect(fingerprintTradeClose(d, d.querySelector(".row-edit")!, 1)).toEqual({ ok: false, status: "WRONG_TEXT" });
    d.querySelector(".row-edit")!.textContent = "بستن";
    expect(fingerprintTradeClose(d, d.querySelector(".row-edit")!, 1)).toEqual({ ok: false, status: "WRONG_COLUMN" });
    const forged = { tag: "BUTTON", text: "بستن", pathInRow: [8, 0], header: [...OPEN_TRADES_HEADERS_OBSERVED], selectorAtPick: "x", pickedAtUtcMs: 1 };
    const res = resolveTradeClose(d, forged, { side: "BUY", volume: 1 });
    expect(res.ok).toBe(false);
    expect(res.candidates.map((c) => c.rejected)).toEqual(["WRONG_COLUMN"]);
  });
  it("a table without the «بستن معامله» header column ⇒ NO_CLOSE_COLUMN", () => {
    const d = doc(fixtureObservedWithOpenTrade());
    const ths = d.querySelectorAll(".open th");
    ths[ths.length - 1]!.textContent = "عملیات";
    expect(fingerprintTradeClose(d, d.querySelector(".row-close")!, 1)).toEqual({ ok: false, status: "NO_CLOSE_COLUMN" });
  });
});

describe("denylist (1.2.1): never a control", () => {
  const d = doc(fixtureObservedWithOpenTrade());
  // An «اوردرها» row with «لغو سفارش» (the observed orders table is empty; this row is FIXTURE only).
  d.querySelector(".orders tbody")!.innerHTML = `<tr><td>خرید</td><td>1</td><td>53000</td><td>01:00</td><td>-</td><td>-</td><td><button class="cancel-order">لغو سفارش</button></td></tr>`;
  it.each([
    [".pf-close", "PORTFOLIO_CLOSE"],
    [".pf-inc", "PORTFOLIO_CONTROL"],
    [".pf-dec", "PORTFOLIO_CONTROL"],
    [".cancel-order", "CANCEL_ORDER"],
    [".news-close", "NEWS_CLOSE"],
    [".pt-unit", "PORTFOLIO_TYPE"],
    [".pt-half", "PORTFOLIO_TYPE"],
    [".t-order", "LIMIT_ORDER_TAB"],
  ])("%s ⇒ %s, and can never be calibrated as a buy/sell button", (sel, why) => {
    const el = d.querySelector(sel)!;
    expect(denyReason(el)).toBe(why);
    expect(DARYAGOLD_ADAPTER.denyReason(el)).toBe(why);
    expect(fingerprintControl("buyButton", el, 1)).toEqual({ ok: false, status: "PORTFOLIO_CLOSE" });
  });
  it("an icon-only control named «افزایش پرتفو» / «لغو سفارش» by aria-label is denied too", () => {
    const x = d.createElement("button");
    x.setAttribute("aria-label", "کاهش پرتفو");
    x.textContent = "−";
    expect(denyReason(x)).toBe("PORTFOLIO_CONTROL");
    x.setAttribute("aria-label", "لغو سفارش");
    expect(denyReason(x)).toBe("CANCEL_ORDER");
  });
  it("the real controls are not denied: «خرید», «فروش», «سریع», the row «بستن»", () => {
    for (const s of [".btn-buy", ".btn-sell", ".t-quick", ".row-close"]) expect([s, denyReason(d.querySelector(s)!)]).toEqual([s, null]);
  });
});

describe("DaryaGold adapter: observed anchors (labels only)", () => {
  it("exposes the observed structural anchors and nothing account-specific", async () => {
    const { DARYAGOLD_OBSERVED_ANCHORS: A } = await import("../sites/daryagold-adapter");
    expect(A.documentTitle).toBe("دموی معاملات مظنه طلا");
    expect(A.breadcrumbHref).toBe("https://daryagold.com/market/demo");
    expect(A.orderCard.allowedTab).toBe("سریع");
    expect(A.portfolioCard.allowedType).toBe("یک واحدی");
    expect([...A.openTrades.headers]).toEqual([...OPEN_TRADES_HEADERS_OBSERVED]);
    expect(JSON.stringify(A)).not.toMatch(/[0-9]{5,}/); // no balances / prices
  });
});
