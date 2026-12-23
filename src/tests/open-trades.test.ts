// «معاملات باز» table and trade-row close button rules (spec §14) on FIXTURE HTML. Nothing here clicks.
import { JSDOM } from "jsdom";
import { OPEN_TRADES_HEADERS_OBSERVED, fingerprintTradeClose, isTradeCloseCalibration, resolveTradeClose, rowFacts, tradeCloseCalibrationStatus, type TradeCloseCalibration } from "../extension/content/open-trades";
import { FIXTURE_OPEN_TRADES_PAGE } from "./fixtures/open-trades-page";
import { FIXTURE_REAL_STRUCTURE_PAGE } from "./fixtures/real-structure-page";
import { EXT_HOST_ID } from "../extension/content/page-reader";

const URL_ = "https://daryagold.com/market/demo/mazaneh";
const doc = (html = FIXTURE_OPEN_TRADES_PAGE) => new JSDOM(html, { url: URL_ }).window.document;
const cal = (d: Document): TradeCloseCalibration => {
  const r = fingerprintTradeClose(d, d.querySelector(".row-close")!, 1);
  if (!r.ok) throw new Error(r.status);
  return r.cal;
};

describe("fingerprintTradeClose (user pick while a trade is open)", () => {
  it("accepts the «بستن» button of a row in the selected «معاملات باز» table with «نوع»/«مقدار» columns", () => {
    const d = doc();
    const r = fingerprintTradeClose(d, d.querySelector(".row-close")!, 5);
    expect(r).toMatchObject({ ok: true, cal: { tag: "BUTTON", text: "بستن", pathInRow: [9, 0], pickedAtUtcMs: 5 } });
    if (r.ok) {
      expect(r.cal.header).toEqual([...OPEN_TRADES_HEADERS_OBSERVED]);
      expect(isTradeCloseCalibration(r.cal)).toBe(true);
    }
  });
  it("rejects the portfolio «بستن», increase/decrease portfolio and «لغو سفارش» (denylist)", () => {
    const d = doc();
    for (const s of [".pf-close", ".pf-inc", ".pf-dec", ".cancel-order"]) expect(fingerprintTradeClose(d, d.querySelector(s)!, 1)).toEqual({ ok: false, status: "DENYLIST" });
  });
  it("rejects a «بستن» inside a table row of the portfolio card (not an open-trades table)", () => {
    const d = doc();
    expect(fingerprintTradeClose(d, d.querySelector(".pf-row-close")!, 1)).toEqual({ ok: false, status: "NOT_IN_OPEN_TRADES" });
  });
  it("rejects when the «معاملات باز» tab is not the selected one", () => {
    const d = doc();
    d.querySelector(".t-open")!.setAttribute("aria-selected", "false");
    d.querySelector(".t-orders")!.setAttribute("aria-selected", "true");
    expect(fingerprintTradeClose(d, d.querySelector(".row-close")!, 1)).toEqual({ ok: false, status: "OPEN_TAB_NOT_SELECTED" });
  });
  it("rejects a portfolio marker inside the open-trades container", () => {
    const d = doc();
    const m = d.createElement("span");
    m.textContent = "ارزش پرتفو";
    d.querySelector(".my-orders")!.appendChild(m);
    expect(fingerprintTradeClose(d, d.querySelector(".row-close")!, 1)).toEqual({ ok: false, status: "IN_PORTFOLIO_CARD" });
  });
  it("rejects buttons that do not say close, header rows, rows without «نوع»/«مقدار», non-row elements, extension elements", () => {
    const d = doc();
    expect(fingerprintTradeClose(d, d.querySelector(".btn-buy")!, 1)).toEqual({ ok: false, status: "WRONG_TEXT" });
    const th = d.querySelector(".open th")!;
    const hb = d.createElement("button");
    hb.textContent = "بستن";
    th.appendChild(hb);
    expect(fingerprintTradeClose(d, hb, 1)).toEqual({ ok: false, status: "HEADER_ROW" });
    const d2 = doc();
    d2.querySelectorAll(".open th")[1]!.textContent = "حجم";
    expect(fingerprintTradeClose(d2, d2.querySelector(".row-close")!, 1)).toEqual({ ok: false, status: "NO_HEADER" });
    const d3 = doc();
    const loose = d3.createElement("button");
    loose.textContent = "بستن";
    d3.querySelector(".open")!.appendChild(loose);
    // outside any row: refused (here already by the denylist, whose «بستن» check sees the portfolio card nearby)
    expect(fingerprintTradeClose(d3, loose, 1).ok).toBe(false);
    const host = d3.createElement("div");
    host.id = EXT_HOST_ID;
    const eb = d3.createElement("button");
    eb.textContent = "بستن";
    host.appendChild(eb);
    d3.body.appendChild(host);
    expect(fingerprintTradeClose(d3, eb, 1)).toEqual({ ok: false, status: "INSIDE_EXTENSION" });
  });
  it("the real-structure FIXTURE (tabs without selection marks) accepts the row button and still denies the portfolio «بستن»", () => {
    const d = doc(FIXTURE_REAL_STRUCTURE_PAGE);
    expect(fingerprintTradeClose(d, d.querySelector(".row-close")!, 1).ok).toBe(true);
    expect(fingerprintTradeClose(d, d.querySelector(".pf-close")!, 1)).toEqual({ ok: false, status: "DENYLIST" });
  });
});

describe("resolveTradeClose (re-identification in the row of THIS position, at click time)", () => {
  it("finds the button in the unique row with matching side and volume", () => {
    const d = doc();
    const r = resolveTradeClose(d, cal(d), { side: "BUY", volume: 1 });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.el.classList.contains("row-close")).toBe(true);
  });
  it("not calibrated ⇒ no element (closing impossible)", () => {
    expect(resolveTradeClose(doc(), null, { side: "BUY", volume: 1 })).toMatchObject({ ok: false, status: "NOT_CALIBRATED" });
    expect(tradeCloseCalibrationStatus(null)).toBe("NOT_CALIBRATED");
  });
  it("side or volume mismatch ⇒ no element, candidates listed with reasons", () => {
    const d = doc();
    const c = cal(d);
    const r1 = resolveTradeClose(d, c, { side: "SELL", volume: 1 });
    expect(r1).toMatchObject({ ok: false, status: "NO_MATCHING_ROW" });
    expect(r1.candidates).toEqual([expect.objectContaining({ side: "BUY", volume: 1, rejected: "side BUY ≠ SELL" })]);
    expect(resolveTradeClose(d, c, { side: "BUY", volume: 2 })).toMatchObject({ ok: false, status: "NO_MATCHING_ROW" });
  });
  it("two rows with the same side and volume ⇒ AMBIGUOUS_ROW (never guesses)", () => {
    const d = doc();
    const c = cal(d);
    const row = d.querySelector(".open-trade")!;
    row.parentElement!.appendChild(row.cloneNode(true));
    expect(resolveTradeClose(d, c, { side: "BUY", volume: 1 })).toMatchObject({ ok: false, status: "AMBIGUOUS_ROW" });
  });
  it("open-trades tab not selected / table gone ⇒ NO_OPEN_TRADES_TABLE", () => {
    const d = doc();
    const c = cal(d);
    d.querySelector(".t-open")!.setAttribute("aria-selected", "false");
    expect(resolveTradeClose(d, c, { side: "BUY", volume: 1 })).toMatchObject({ ok: false, status: "NO_OPEN_TRADES_TABLE" });
  });
  it("the button at the calibrated path changed into «لغو سفارش» or another text ⇒ rejected", () => {
    const d = doc();
    const c = cal(d);
    d.querySelector(".row-close")!.textContent = "لغو سفارش";
    expect(resolveTradeClose(d, c, { side: "BUY", volume: 1 }).ok).toBe(false);
    const d2 = doc();
    const c2 = cal(d2);
    d2.querySelector(".row-close")!.textContent = "ویرایش";
    expect(resolveTradeClose(d2, c2, { side: "BUY", volume: 1 })).toMatchObject({ ok: false, status: "CHANGED" });
  });
  it("disabled button ⇒ rejected", () => {
    const d = doc();
    const c = cal(d);
    (d.querySelector(".row-close") as HTMLButtonElement).disabled = true;
    expect(resolveTradeClose(d, c, { side: "BUY", volume: 1 })).toMatchObject({ ok: false, status: "DISABLED" });
  });
  it("a forged calibration whose path points elsewhere in the row never reaches the portfolio «بستن»", () => {
    const d = doc();
    const forged = { ...cal(d), pathInRow: [0] };
    expect(resolveTradeClose(d, forged, { side: "BUY", volume: 1 }).ok).toBe(false);
  });
  it("rowFacts reads side and volume from the header columns (Persian digits)", () => {
    const d = doc();
    expect(rowFacts(d.querySelector(".open-trade")!, ["نوع", "مقدار", "قیمت ورود", "سود/زیان", "عملیات"])).toMatchObject({ side: "BUY", volume: 1 });
  });
});
