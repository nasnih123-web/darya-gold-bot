// 1.2.1 demo verification: exact URL + document title + site breadcrumb link; lock page ⇒ NOT verified. FIXTURE HTML only.
import { JSDOM } from "jsdom";
import { DEMO_BREADCRUMB_HREF, DEMO_DOC_TITLE, RELOAD_HINT_FA, findDemoBreadcrumb, hasActiveDemoNav, isAccessLocked, verifyDemo } from "../extension/content/demo-verify";
import { EXT_HOST_ID } from "../extension/content/page-reader";
import { FIXTURE_ACCESS_LOCKED_PAGE, FIXTURE_OBSERVED_PAGE } from "./fixtures/observed-page-2026-12-24";

const URL_ = "https://daryagold.com/market/demo/mazaneh";
const doc = (html = FIXTURE_OBSERVED_PAGE, url = URL_) => new JSDOM(html, { url }).window.document;

describe("verifyDemo (1.2.1) on the observed structure", () => {
  it("constants are the observed values", () => {
    expect(DEMO_DOC_TITLE).toBe("دموی معاملات مظنه طلا");
    expect(DEMO_BREADCRUMB_HREF).toBe("https://daryagold.com/market/demo");
  });
  it("verifies: exact URL + title + breadcrumb link → /market/demo; active «🎮 دمو» nav is reported as supporting", () => {
    const v = verifyDemo(doc(), URL_);
    expect(v).toMatchObject({ verified: true, reason: "OK", activeDemoNav: true, hintFa: null });
    expect(v.evidence).toContain(DEMO_DOC_TITLE);
  });
  it("the active nav is supporting only: without it, still verified; with only it, not verified", () => {
    const d = doc();
    d.querySelector(".nav-demo")!.classList.remove("active");
    expect(verifyDemo(d, URL_)).toMatchObject({ verified: true, activeDemoNav: false });
    const d2 = doc();
    d2.querySelector(".crumb")!.remove();
    expect(hasActiveDemoNav(d2)).toBe(true);
    expect(verifyDemo(d2, URL_)).toMatchObject({ verified: false, reason: "NO_BREADCRUMB" });
  });
  it("wrong / missing document title ⇒ TITLE", () => {
    const d = doc();
    d.title = "معاملات مظنه طلا";
    expect(verifyDemo(d, URL_)).toMatchObject({ verified: false, reason: "TITLE" });
    const d2 = doc();
    d2.title = "";
    expect(verifyDemo(d2, URL_).reason).toBe("TITLE");
  });
  it("breadcrumb must be a site-owned visible LINK with the exact text and href → /market/demo", () => {
    const span = doc();
    span.querySelector(".crumb")!.innerHTML = "<span>دمو معاملات مظنه</span>";
    expect(verifyDemo(span, URL_).reason).toBe("NO_BREADCRUMB");
    for (const href of ["/market/mazaneh", "https://evil.example/market/demo", "https://www.daryagold.com/market/demo", "https://u:p@daryagold.com/market/demo", "/market/demo/x"]) {
      const d = doc();
      d.querySelector(".crumb-demo")!.setAttribute("href", href);
      expect([href, verifyDemo(d, URL_).reason]).toEqual([href, "NO_BREADCRUMB"]);
    }
    for (const href of ["/market/demo", "/market/demo/", "https://daryagold.com/market/demo?x=1"]) {
      const d = doc();
      d.querySelector(".crumb-demo")!.setAttribute("href", href);
      expect([href, verifyDemo(d, URL_).verified]).toEqual([href, true]);
    }
    const hidden = doc();
    hidden.querySelector(".crumb")!.setAttribute("hidden", "");
    expect(findDemoBreadcrumb(hidden, URL_)).toBeNull();
  });
  it("a breadcrumb-looking link inside the extension host never counts", () => {
    const d = doc();
    d.querySelector(".crumb")!.remove();
    const host = d.createElement("div");
    host.id = EXT_HOST_ID;
    host.innerHTML = `<a href="/market/demo">دمو معاملات مظنه</a>`;
    d.body.appendChild(host);
    expect(verifyDemo(d, URL_).reason).toBe("NO_BREADCRUMB");
  });
  it("URL is checked first: any other path / host ⇒ URL", () => {
    for (const u of ["https://daryagold.com/market/mazaneh", "https://www.daryagold.com/market/demo/mazaneh", "http://daryagold.com/market/demo/mazaneh"]) expect(verifyDemo(doc(FIXTURE_OBSERVED_PAGE, u), u).reason).toBe("URL");
  });
});

describe("«دسترسی محدود» lock page (observed on first render after sign-in)", () => {
  it("is NOT_VERIFIED with the Persian reload hint, even with title + breadcrumb present", () => {
    const d = doc(FIXTURE_ACCESS_LOCKED_PAGE);
    expect(isAccessLocked(d)).toBe(true);
    expect(verifyDemo(d, URL_)).toMatchObject({ verified: false, reason: "ACCESS_LOCKED", hintFa: RELOAD_HINT_FA });
    expect(RELOAD_HINT_FA).toBe("صفحه را یک بار تازه کنید");
  });
  it("a lock text inside the extension or hidden does not count; the normal page is not locked", () => {
    expect(isAccessLocked(doc())).toBe(false);
    const d = doc();
    const host = d.createElement("div");
    host.id = EXT_HOST_ID;
    host.innerHTML = "<p>دسترسی محدود</p>";
    d.body.appendChild(host);
    const hid = d.createElement("p");
    hid.hidden = true;
    hid.textContent = "دسترسی محدود";
    d.body.appendChild(hid);
    expect(verifyDemo(d, URL_).verified).toBe(true);
  });
});
