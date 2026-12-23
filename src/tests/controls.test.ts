// Control calibration tests on FIXTURE HTML. Nothing here (or in the code under test) clicks.
import { JSDOM } from "jsdom";
import { fingerprintControl, isControlCalibration, readVolume, validateControl } from "../extension/content/controls";
import { EXT_HOST_ID } from "../extension/content/page-reader";
import { FIXTURE_CONTROLS_PAGE } from "./fixtures/controls-page";

const URL_ = "https://daryagold.com/market/demo/mazaneh";
const doc = () => new JSDOM(FIXTURE_CONTROLS_PAGE, { url: URL_ }).window.document;

describe("fingerprintControl", () => {
  it("stores buy/sell/volume fingerprints", () => {
    const d = doc();
    const buy = fingerprintControl("buyButton", d.querySelector(".buy")!, 1);
    expect(buy).toMatchObject({ ok: true, fp: { tag: "BUTTON", text: "خرید" } });
    const vol = fingerprintControl("volumeInput", d.querySelector("input")!, 1);
    expect(vol).toMatchObject({ ok: true, fp: { tag: "INPUT", text: "" } });
    expect(fingerprintControl("volumeInput", d.querySelector(".buy")!, 1)).toEqual({ ok: false, status: "WRONG_KIND" });
  });
  it("rejects the PORTFOLIO close control as any control (the trade-row close button has its own calibration, see open-trades.test.ts)", () => {
    const d = doc();
    for (const f of ["buyButton", "sellButton", "volumeInput", "tpInput", "slInput"] as const) expect(fingerprintControl(f, d.querySelector(".close-portfolio")!, 1).ok).toBe(false);
    expect(fingerprintControl("buyButton", d.querySelector(".close-portfolio")!, 1)).toEqual({ ok: false, status: "PORTFOLIO_CLOSE" });
  });
  it("a pre-1.0 stored tradeCloseButton key is tolerated on load and stripped (must be recalibrated)", async () => {
    const { stripLegacyControls } = await import("../extension/content/controls");
    const legacy = { buyButton: { selector: ".buy", tag: "BUTTON", text: "خرید", rowSelector: null, pickedAtUtcMs: 1 }, tradeCloseButton: { selector: ".close-trade", tag: "BUTTON", text: "بستن معامله", rowSelector: "tr", pickedAtUtcMs: 1 } };
    expect(isControlCalibration(legacy)).toBe(true);
    const r = stripLegacyControls(legacy as never);
    expect(Object.keys(r.controls)).toEqual(["buyButton"]);
    expect(r.dropped).toEqual(["tradeCloseButton"]);
  });
  it("rejects extension-owned elements", () => {
    const d = doc();
    const host = d.createElement("div");
    host.id = EXT_HOST_ID;
    const b = d.createElement("button");
    host.appendChild(b);
    d.body.appendChild(host);
    expect(fingerprintControl("buyButton", b, 1)).toEqual({ ok: false, status: "INSIDE_EXTENSION" });
  });
});

describe("validateControl (re-validation after reload / DOM change)", () => {
  it("OK on an unchanged page (simulated reload = new document with the same HTML)", () => {
    const r = fingerprintControl("buyButton", doc().querySelector(".buy")!, 1);
    if (!r.ok) throw new Error("fixture");
    expect(validateControl(doc(), "buyButton", r.fp)).toBe("OK");
  });
  it("CHANGED when text/tag changed, MISSING when gone, AMBIGUOUS when duplicated", () => {
    const r = fingerprintControl("buyButton", doc().querySelector(".buy")!, 1);
    if (!r.ok) throw new Error("fixture");
    const d1 = doc();
    d1.querySelector(".buy")!.textContent = "فروش";
    expect(validateControl(d1, "buyButton", r.fp)).toBe("CHANGED");
    const d2 = doc();
    d2.querySelector(".buy")!.remove();
    expect(validateControl(d2, "buyButton", r.fp)).not.toBe("OK");
    const d3 = doc();
    d3.querySelector(".trade")!.insertAdjacentHTML("beforeend", "<button class='buy'>خرید</button>");
    expect(["AMBIGUOUS", "CHANGED"]).toContain(validateControl(d3, "buyButton", r.fp));
    expect(validateControl(doc(), "sellButton", undefined)).toBe("NOT_CALIBRATED");
  });
  it("reads (never writes) the volume", () => {
    const r = fingerprintControl("volumeInput", doc().querySelector("input")!, 1);
    if (!r.ok) throw new Error("fixture");
    const d = doc();
    expect(readVolume(d, r.fp)).toBe(2);
    expect((d.querySelector("input") as HTMLInputElement).value).toBe("۲");
  });
  it("storage validator", () => {
    expect(isControlCalibration({ buyButton: { selector: "a", tag: "BUTTON", text: "x", rowSelector: null, pickedAtUtcMs: 1 } })).toBe(true);
    expect(isControlCalibration({ orderButton: {} })).toBe(false);
    expect(isControlCalibration({ buyButton: { selector: 1 } })).toBe(false);
  });
});
