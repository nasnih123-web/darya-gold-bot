// 1.2 multi-site architecture: adapters, registry and the click policy. FIXTURE URLs/pages only.
import { describe, expect, it } from "vitest";
import { JSDOM } from "jsdom";
import { DARYAGOLD_ADAPTER } from "../sites/daryagold-adapter";
import { genericAdapter, siteIdFor } from "../sites/generic-adapter";
import { BUILTIN_ADAPTERS, newGenericSite, SiteRegistry } from "../sites/registry";
import { CLICK_CAPABLE_ADAPTERS, clickPolicy, normaliseOrigin, sameOrigin } from "../sites/site-adapter";

const DEMO = "https://daryagold.com/market/demo/mazaneh";
const g = (origin: string, pathPrefix = "") => ({ origin, labelFa: "FIXTURE", pathPrefix, roundTripCost: null, addedAtUtcMs: 0 });

describe("DaryaGold adapter (unchanged behaviour behind the interface)", () => {
  it("activates only on the exact demo URL; real-market and look-alike URLs are refused", () => {
    expect(DARYAGOLD_ADAPTER.matchesUrl(DEMO)).toBe(true);
    expect(DARYAGOLD_ADAPTER.matchesUrl(`${DEMO}/`)).toBe(true);
    for (const u of ["https://daryagold.com/market/mazaneh", "https://www.daryagold.com/market/demo/mazaneh", "http://daryagold.com/market/demo/mazaneh", "https://daryagold.com.evil.io/market/demo/mazaneh", "https://u:p@daryagold.com/market/demo/mazaneh"]) expect(DARYAGOLD_ADAPTER.matchesUrl(u)).toBe(false);
  });
  it("declares price, spread, balances/portfolio/margin, volume, buy/sell and open-trade row close; demo-gated clicking", () => {
    const ids = DARYAGOLD_ADAPTER.readFields.map((f) => f.id);
    for (const f of ["mazanehPrice", "spread", "totalBalance", "portfolioValue", "blockedAmount", "margin", "demoIndicator"]) expect(ids).toContain(f);
    expect(DARYAGOLD_ADAPTER.readFields.filter((f) => f.isPrice).map((f) => f.id)).toEqual(["mazanehPrice"]);
    expect(DARYAGOLD_ADAPTER.controlFields).toEqual(expect.arrayContaining(["buyButton", "sellButton", "volumeInput", "openTradeRowClose"]));
    expect(DARYAGOLD_ADAPTER.clickCapability).toBe("GATED_DEMO");
    expect(DARYAGOLD_ADAPTER.demoUrlAllowlist).toEqual([DEMO]);
  });
  it("demo verification comes from the site's own title + breadcrumb link, never from a bare «دمو»", () => {
    const ok = new JSDOM(`<head><title>دموی معاملات مظنه طلا</title></head><body><a href="/market/demo">دمو معاملات مظنه</a></body>`, { url: DEMO }).window.document;
    const bare = new JSDOM(`<body><a>دمو</a></body>`).window.document;
    expect(DARYAGOLD_ADAPTER.verifyDemo(ok, DEMO).verified).toBe(true);
    expect(DARYAGOLD_ADAPTER.verifyDemo(bare, DEMO).verified).toBe(false);
    expect(DARYAGOLD_ADAPTER.verifyDemo(ok, "https://daryagold.com/market/mazaneh").verified).toBe(false);
  });
  it("denylist: portfolio close / cancel order", () => {
    const d = new JSDOM(`<div>پرتفوی شما<button id=x>بستن</button></div><button id=y>لغو سفارش</button>`).window.document;
    expect(DARYAGOLD_ADAPTER.denyReason(d.getElementById("x") as Element)).toBe("PORTFOLIO_CLOSE");
    expect(DARYAGOLD_ADAPTER.denyReason(d.getElementById("y") as Element)).toBe("CANCEL_ORDER");
  });
});

describe("generic calibrated adapter", () => {
  it("observation only: no controls, no demo verification, no click capability, everything denied", () => {
    const a = genericAdapter(g("https://example-gold.ir"));
    expect(a.kind).toBe("GENERIC_CALIBRATED");
    expect(a.clickCapability).toBe("NONE");
    expect(a.controlFields).toEqual([]);
    expect(a.demoUrlAllowlist).toEqual([]);
    const d = new JSDOM(`<body><h1>دموی معاملات مظنه</h1><button id=b>خرید</button></body>`).window.document;
    expect(a.verifyDemo(d, "https://example-gold.ir/").verified).toBe(false);
    expect(a.denyReason(d.getElementById("b") as Element)).toBe("GENERIC_SITE_NO_CONTROLS");
    expect(a.id).toBe(siteIdFor("https://example-gold.ir"));
  });
  it("matches its exact https origin (and optional path prefix) only", () => {
    const a = genericAdapter(g("https://example-gold.ir", "/trade"));
    expect(a.matchesUrl("https://example-gold.ir/trade/xau")).toBe(true);
    expect(a.matchesUrl("https://example-gold.ir/other")).toBe(false);
    expect(a.matchesUrl("https://sub.example-gold.ir/trade")).toBe(false);
    expect(a.matchesUrl("http://example-gold.ir/trade")).toBe(false);
    expect(a.matchesUrl("https://x:y@example-gold.ir/trade")).toBe(false);
  });
});

describe("click policy (build-level table + permission scope)", () => {
  it("only DaryaGold is in the frozen click-capable table, and only with its permission record", () => {
    expect(Object.keys(CLICK_CAPABLE_ADAPTERS)).toEqual(["daryagold-demo-mazaneh"]);
    expect(Object.isFrozen(CLICK_CAPABLE_ADAPTERS)).toBe(true);
    expect(clickPolicy(DARYAGOLD_ADAPTER, null).mayClick).toBe(false);
    expect(clickPolicy(DARYAGOLD_ADAPTER, "https://other.example/").mayClick).toBe(false);
    expect(clickPolicy(DARYAGOLD_ADAPTER, DEMO).mayClick).toBe(true);
  });
  it("a generic site can never click, whatever permission is presented", () => {
    const a = genericAdapter(g("https://example-gold.ir"));
    const p = clickPolicy(a, DEMO);
    expect(p.mayClick).toBe(false);
    expect(p.reasonsFa.length).toBeGreaterThanOrEqual(3);
    // Even a forged generic adapter claiming GATED_DEMO with DaryaGold's id kind GENERIC is refused.
    expect(clickPolicy({ ...a, clickCapability: "GATED_DEMO", demoUrlAllowlist: [DEMO] }, DEMO).mayClick).toBe(false);
  });
});

describe("registry", () => {
  it("built-in first; generic by origin; unknown ⇒ null; a generic entry cannot shadow DaryaGold", () => {
    const r = new SiteRegistry([g("https://example-gold.ir"), g("https://daryagold.com")]);
    expect(r.resolve(DEMO)).toBe(DARYAGOLD_ADAPTER);
    expect(r.resolve("https://daryagold.com/market/mazaneh")).toBeNull();
    expect(r.resolve("https://example-gold.ir/x")?.id).toBe("generic:https://example-gold.ir");
    expect(r.resolve("https://unknown.example/")).toBeNull();
    expect(r.list().map((a) => a.id)).toEqual(["daryagold-demo-mazaneh", "generic:https://example-gold.ir"]);
    expect(r.byId("generic:https://example-gold.ir")?.kind).toBe("GENERIC_CALIBRATED");
    expect(BUILTIN_ADAPTERS).toEqual([DARYAGOLD_ADAPTER]);
  });
  it("adding a site: https origin only, built-in origins refused", () => {
    expect(newGenericSite("example-gold.ir", "طلا", 1)).toMatchObject({ ok: true, site: { origin: "https://example-gold.ir" } });
    expect(newGenericSite("http://example-gold.ir", "", 1).ok).toBe(false);
    expect(newGenericSite("https://example-gold.ir:8443", "", 1).ok).toBe(false);
    expect(newGenericSite("https://daryagold.com", "", 1).ok).toBe(false);
    expect(newGenericSite("localhost", "", 1).ok).toBe(false);
    expect(normaliseOrigin("https://a:b@example.ir")).toBeNull();
    expect(sameOrigin("https://example.ir/x", "https://example.ir")).toBe(true);
  });
});
