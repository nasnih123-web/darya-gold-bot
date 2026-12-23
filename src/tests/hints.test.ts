// Calibration hints + denylist on the FIXTURE modelled on the real page structure.
import { JSDOM } from "jsdom";
import { denyReason, findControlCandidate, findDemoHeading, findReadCandidate } from "../extension/content/hints";
import { fingerprintControl, validateControl } from "../extension/content/controls";
import { readField } from "../extension/content/page-reader";
import { verifyDemo } from "../extension/content/demo-verify";
import { FIXTURE_REAL_STRUCTURE_PAGE } from "./fixtures/real-structure-page";

const URL_ = "https://daryagold.com/market/demo/mazaneh";
const doc = (html = FIXTURE_REAL_STRUCTURE_PAGE) => new JSDOM(html, { url: URL_ }).window.document;

describe("text-anchored read hints (validated)", () => {
  it.each([
    ["mazanehPrice", 52696],
    ["spread", 3],
    ["totalBalance", 995_000_000],
    ["portfolioValue", 3_932_000],
    ["blockedAmount", 0],
    ["margin", 2_300_000],
    ["lineValue", 23_000],
  ] as const)("%s → unique element that reads %d", (field, value) => {
    const d = doc();
    const c = findReadCandidate(d, field);
    expect(c.ok).toBe(true);
    if (c.ok) expect(readField(d, c.selector)).toMatchObject({ status: "OK", value });
  });
  it("order-book «قیمت لحظه‌ای» does not hijack the order-card price; missing label → no candidate", () => {
    const d = doc();
    const c = findReadCandidate(d, "mazanehPrice");
    if (c.ok) expect(d.querySelector(c.selector)!.closest(".order-card")).not.toBeNull();
    d.querySelector(".portfolio-card")!.remove();
    expect(findReadCandidate(d, "margin")).toEqual({ ok: false, reason: "LABEL_NOT_FOUND" });
  });
  it("buy/sell/volume candidates come from the «ثبت سفارش» card", () => {
    const d = doc();
    for (const [f, cls] of [["buyButton", "btn-buy"], ["sellButton", "btn-sell"]] as const) {
      const c = findControlCandidate(d, f);
      expect(c.ok && d.querySelector(c.selector)!.classList.contains(cls)).toBe(true);
    }
    const v = findControlCandidate(d, "volumeInput");
    expect(v.ok && d.querySelector(v.selector)!.getAttribute("placeholder")).toBe("وارد کنید...");
  });
});

describe("CLOSE-PORTFOLIO DENYLIST", () => {
  it("the «بستن» button in «پرتفوی شما» is denied, as are increase/decrease portfolio and cancel-order", () => {
    const d = doc();
    expect(denyReason(d.querySelector(".pf-close")!)).toBe("PORTFOLIO_CLOSE");
    expect(denyReason(d.querySelector(".pf-inc")!)).toBe("PORTFOLIO_CONTROL");
    expect(denyReason(d.querySelector(".pf-dec")!)).toBe("PORTFOLIO_CONTROL");
    expect(denyReason(d.querySelector(".row-close")!)).toBeNull();
  });
  it("it can never be calibrated as ANY control", () => {
    const d = doc();
    for (const f of ["buyButton", "sellButton", "volumeInput", "tpInput", "slInput"] as const) {
      expect(fingerprintControl(f, d.querySelector(".pf-close")!, 1).ok).toBe(false);
    }
  });
  it("the trade-row close button can never be the portfolio «بستن»; a stored fingerprint that later resolves to it is rejected", async () => {
    const { fingerprintTradeClose } = await import("../extension/content/open-trades");
    const d = doc();
    expect(fingerprintTradeClose(d, d.querySelector(".pf-close")!, 1)).toEqual({ ok: false, status: "DENYLIST" });
    expect(fingerprintTradeClose(d, d.querySelector(".row-close")!, 1).ok).toBe(true);
    const forged = { selector: ".pf-close", tag: "BUTTON", text: "بستن", rowSelector: null, pickedAtUtcMs: 1 };
    expect(validateControl(d, "buyButton", { ...forged })).toBe("PORTFOLIO_CLOSE");
  });
});

describe("demo verification on the real structure", () => {
  it("verifies by document title + site breadcrumb link, outside extension elements", () => {
    const d = doc();
    expect(findDemoHeading(d)!.textContent).toBe("دمو معاملات مظنه");
    expect(verifyDemo(d, URL_)).toMatchObject({ verified: true, reason: "OK", activeDemoNav: false });
  });
  it("nav «دمو» menu + another extension's «فقط دمو» panel alone do NOT verify", () => {
    const d = doc();
    d.querySelector(".crumb")!.remove();
    expect(verifyDemo(d, URL_)).toMatchObject({ verified: false, reason: "NO_BREADCRUMB" });
    const full = doc();
    expect(verifyDemo(full, URL_, ".nav-dd:nth-of-type(2)").reason).toBe("CALIBRATED_NO_DEMO_TEXT");
    expect(verifyDemo(full, URL_, ".legacy-ext-panel .tag").reason).toBe("CALIBRATED_NO_DEMO_TEXT");
  });
  it("wrong path never verifies", () => {
    expect(verifyDemo(doc(), "https://daryagold.com/market/mazaneh").verified).toBe(false);
  });
});
