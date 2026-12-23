// 1.2.1 label-anchored readers, «نوع پرتفو», order card and order book on the FIXTURE of the observed structure.
import { JSDOM } from "jsdom";
import { parseOrderBook, readLabelledFields, readOrderCard, readPortfolioType, selectionOf, splitBookRow } from "../extension/content/observed-page";
import { EXT_HOST_ID } from "../extension/content/page-reader";
import { FIXTURE_OBSERVED_PAGE } from "./fixtures/observed-page-2026-12-24";

const URL_ = "https://daryagold.com/market/demo/mazaneh";
const doc = (html = FIXTURE_OBSERVED_PAGE) => new JSDOM(html, { url: URL_ }).window.document;

describe("readLabelledFields (by the observed labels)", () => {
  it("reads every field: Persian-digit price, «اسپرد: 3» chip, balances, «2,300,000تومان» without a space", () => {
    const r = readLabelledFields(doc());
    expect(r.mazanehPrice).toMatchObject({ status: "OK", value: 53008, anchor: "LABEL" });
    expect(r.spread).toMatchObject({ status: "OK", value: 3 });
    expect(r.totalBalance).toMatchObject({ status: "OK", value: 900_000_000 });
    expect(r.portfolioValue).toMatchObject({ status: "OK", value: 4_000_000 });
    expect(r.blockedAmount).toMatchObject({ status: "OK", value: 0 });
    expect(r.margin).toMatchObject({ status: "OK", value: 2_300_000, rawText: "2,300,000تومان" });
    expect(r.lineValue).toMatchObject({ status: "OK", value: 23_000, rawText: "23,000تومان" });
  });
  it("the order-book divider «قیمت لحظه‌ای» is NOT mistaken for «قیمت لحظه‌ای بازار»", () => {
    const d = doc();
    d.querySelector(".live-price")!.textContent = "۵۳۰۱۹";
    expect(readLabelledFields(d).mazanehPrice.value).toBe(53019);
  });
  it("a missing label is MISSING (never a guessed value); a dash is not a value", () => {
    const d = doc();
    d.querySelector(".v-margin")!.closest(".box")!.remove();
    d.querySelector(".live-price")!.textContent = "—";
    const r = readLabelledFields(d);
    expect(r.margin).toMatchObject({ status: "MISSING", value: null, hint: "LABEL_NOT_FOUND" });
    expect(r.mazanehPrice.value).toBeNull();
    expect(r.mazanehPrice.status).not.toBe("OK");
  });
  it("labels inside the extension host are ignored", () => {
    const d = doc();
    d.querySelector(".v-line")!.closest(".box")!.remove();
    const host = d.createElement("div");
    host.id = EXT_HOST_ID;
    host.innerHTML = `<div><h2>پرتفوی شما</h2><span>مقدار هر خط</span><b>99,000تومان</b></div>`;
    d.body.appendChild(host);
    expect(readLabelledFields(d).lineValue.status).toBe("MISSING");
  });
});

describe("readPortfolioType «نوع پرتفو»", () => {
  it("reads the selected toggle: «یک واحدی» → UNIT, «نیم واحدی» → HALF_UNIT", () => {
    expect(readPortfolioType(doc())).toBe("UNIT");
    const d = doc();
    d.querySelector(".pt-unit")!.classList.remove("active");
    d.querySelector(".pt-half")!.classList.add("active");
    expect(readPortfolioType(d)).toBe("HALF_UNIT");
  });
  it("aria-pressed is honoured", () => {
    const d = doc();
    d.querySelector(".pt-unit")!.classList.remove("active");
    d.querySelector(".pt-unit")!.setAttribute("aria-pressed", "false");
    d.querySelector(".pt-half")!.setAttribute("aria-pressed", "true");
    expect(readPortfolioType(d)).toBe("HALF_UNIT");
  });
  it("UNKNOWN when neither / both are marked, or the label is missing / outside «پرتفوی شما»", () => {
    const none = doc();
    none.querySelector(".pt-unit")!.classList.remove("active");
    expect(readPortfolioType(none)).toBe("UNKNOWN");
    const both = doc();
    both.querySelector(".pt-half")!.classList.add("active");
    expect(readPortfolioType(both)).toBe("UNKNOWN");
    const gone = doc();
    gone.querySelector(".pf-type")!.remove();
    expect(readPortfolioType(gone)).toBe("UNKNOWN");
    const moved = doc();
    const box = moved.querySelector(".pf-type")!;
    moved.body.appendChild(box);
    expect(readPortfolioType(moved)).toBe("UNKNOWN");
  });
});

describe("readOrderCard «ثبت سفارش»", () => {
  it("finds tabs, «حجم» stepper input, «حد ضرر»/«حد سود», «خرید»/«فروش»; «سریع» selected", () => {
    expect(readOrderCard(doc())).toEqual({ found: true, tab: "QUICK", volumeInput: true, stopLossInput: true, takeProfitInput: true, buyButton: true, sellButton: true });
  });
  it("«اوردر» selected ⇒ ORDER; no marker ⇒ UNKNOWN; no card ⇒ found=false", () => {
    const d = doc();
    d.querySelector(".t-quick")!.classList.remove("active");
    d.querySelector(".t-order")!.classList.add("active");
    expect(readOrderCard(d).tab).toBe("ORDER");
    const u = doc();
    u.querySelector(".t-quick")!.classList.remove("active");
    expect(readOrderCard(u).tab).toBe("UNKNOWN");
    const g = doc();
    g.querySelector(".order-card")!.remove();
    expect(readOrderCard(g).found).toBe(false);
  });
  it("selectionOf: aria/data-state/class/radio", () => {
    const d = new JSDOM(`<b aria-selected="true"></b><b data-state="inactive"></b><b class="x is-active"></b><label><input type="radio" checked></label><b></b>`).window.document;
    const [a, b, c, l, e] = Array.from(d.body.children);
    expect([selectionOf(a!), selectionOf(b!), selectionOf(c!), selectionOf(l!), selectionOf(e!)]).toEqual([true, false, true, true, null]);
  });
});

describe("splitBookRow (Persian-digit quantity concatenated with Latin-digit price)", () => {
  it.each([
    [["۵53026"], 53008, { quantity: 5, price: 53026 }],
    [["۱۰53023"], 53008, { quantity: 10, price: 53023 }],
    [["۲۰52999"], null, { quantity: 20, price: 52999 }],
    [["53026۵"], 53008, { quantity: 5, price: 53026 }],
    [["۵", "53026"], 53008, { quantity: 5, price: 53026 }],
    [["53026", "5"], 53008, { quantity: 5, price: 53026 }],
    [["۵ | 53,026"], 53008, { quantity: 5, price: 53026 }],
  ] as const)("%j (mid %s)", (cells, mid, want) => {
    expect(splitBookRow(cells, mid)).toEqual(want);
  });
  it("ambiguous or non-numeric rows are rejected (no guess)", () => {
    expect(splitBookRow(["553026"], 53008)).toBeNull(); // same script, no separator
    expect(splitBookRow(["مقدار", "قیمت"], 53008)).toBeNull();
    expect(splitBookRow(["5", "6"], 53008)).toBeNull(); // neither near mid, same script
    expect(splitBookRow(["۵53026", "x"], 53008)).toBeNull();
  });
});

describe("parseOrderBook «سفارش ها» — OBSERVED quote only", () => {
  it("asks above / bids below the «قیمت لحظه‌ای» divider; best ask/bid, width, step 3, divider inside (first observed read: ±3)", () => {
    const b = parseOrderBook(doc());
    expect(b).toMatchObject({ label: "OBSERVED_ORDER_BOOK", executableConfirmed: false, status: "OK", bestAsk: 53011, bestBid: 53005, widthLines: 6, dividerPrice: 53008, levelStep: 3, dividerInside: true, unparsedRows: 0 });
    expect(b.asks).toHaveLength(6);
    expect(b.bids).toHaveLength(6);
    expect(b.asks[0]).toEqual({ quantity: 5, price: 53026 });
    expect(b.bids[5]).toEqual({ quantity: 13, price: 52990 });
    expect((b.bestAsk ?? 0) - (b.dividerPrice ?? 0)).toBe(3);
    expect((b.dividerPrice ?? 0) - (b.bestBid ?? 0)).toBe(3);
  });
  it("the later observed read (best ask 53022 / best bid 53001 around mid 53004) parses and flags nothing crossed", () => {
    const d = doc();
    d.querySelector(".asks")!.innerHTML = `<div>۳53028</div><div>۴53025</div><div>۹53022</div>`;
    d.querySelector(".mid span:last-child")!.textContent = "53004";
    d.querySelector(".bids")!.innerHTML = `<div>۸53001</div><div>۲52998</div><div>۱52995</div>`;
    expect(parseOrderBook(d)).toMatchObject({ status: "OK", bestAsk: 53022, bestBid: 53001, widthLines: 21, dividerPrice: 53004, levelStep: 3, dividerInside: true });
  });
  it("crossed book ⇒ CROSSED; one side empty ⇒ EMPTY_SIDE; no divider ⇒ NO_DIVIDER; no panel ⇒ NOT_FOUND", () => {
    const x = doc();
    x.querySelector(".asks")!.innerHTML = `<div>۵53000</div>`;
    expect(parseOrderBook(x).status).toBe("CROSSED");
    const e = doc();
    e.querySelector(".bids")!.innerHTML = "";
    expect(parseOrderBook(e).status).toBe("EMPTY_SIDE");
    const n = doc();
    n.querySelector(".mid")!.remove();
    expect(parseOrderBook(n).status).toBe("NO_DIVIDER");
    const g = doc();
    g.querySelector(".book")!.remove();
    expect(parseOrderBook(g).status).toBe("NOT_FOUND");
  });
  it("unparseable rows are counted, never guessed", () => {
    const d = doc();
    d.querySelector(".asks")!.insertAdjacentHTML("beforeend", `<div>553026</div>`);
    const b = parseOrderBook(d);
    expect(b.unparsedRows).toBe(1);
    expect(b.asks).toHaveLength(6);
  });
});
