/**
 * 1.3.1 — several DaryaGold-bot builds installed at once (owner report, Chrome/Windows: 1.2.0 + 1.2.1 +
 * 1.3.0-dev loaded together; on the demo page only the panels of the older builds were seen).
 *
 * Root cause (reproduced below with the ≤1.3.0 mount + guard logic, copied verbatim from
 * Panel.mount() and ContentApp.activate() of 1.2.0 … 1.3.0): every build used the SAME panel host id
 * «dg-latency-bot-host». Content scripts of different extensions share the page DOM (only their JS
 * worlds are isolated), so each build's mount() removed every other build's host as a "stray
 * duplicate", and each build's MutationObserver guard re-mounted its own host when it was removed —
 * an unbounded remove/re-mount fight between builds. Which panel is on screen at any moment depends on
 * load order and timing; the new build can be the one removed.
 */
import "fake-indexeddb/auto";
import { JSDOM } from "jsdom";
import { Panel } from "../extension/panel/panel";
import { FIXTURE_DEMO_PAGE } from "./fixtures/demo-page";

const DEMO_URL = "https://daryagold.com/market/demo/mazaneh";
const flush = () => new Promise((r) => setTimeout(r, 0));

/** The ≤1.3.0 host id shared by every older build. */
const OLD_SHARED_ID = "dg-latency-bot-host";

/**
 * One OLDER build's content script (≤1.3.0), reduced to its panel logic: mount() removes every other
 * element with the shared id, and the guard re-mounts when its host disappears. The remount count is
 * capped at `cap` only so the test terminates — the real code has no cap.
 */
export function legacyInstance(doc: Document, win: Window & typeof globalThis, cap = 50) {
  let host: HTMLElement | null = null;
  let remounts = 0;
  const mount = () => {
    for (const e of Array.from(doc.querySelectorAll(`#${OLD_SHARED_ID}`))) if (e !== host) e.remove();
    if (host && host.isConnected) return;
    if (!host) {
      host = doc.createElement("div");
      host.id = OLD_SHARED_ID;
      host.setAttribute("data-dg-ext", "panel");
      host.attachShadow({ mode: "closed" });
    }
    doc.body.appendChild(host);
  };
  mount();
  const guard = new win.MutationObserver(() => {
    if (remounts >= cap) return;
    if (!(host && host.isConnected)) {
      remounts += 1;
      mount();
    }
    if (doc.querySelectorAll(`#${OLD_SHARED_ID}`).length > 1) mount();
  });
  guard.observe(doc.documentElement, { childList: true, subtree: true });
  return { get mounted() { return !!host && host.isConnected; }, get remounts() { return remounts; }, get host() { return host; }, stop: () => guard.disconnect() };
}

describe("root cause (≤1.3.0): all builds share one panel host id", () => {
  it("two older builds on one page remove each other's panel in an unbounded loop (capped here at 50 re-mounts each)", async () => {
    const dom = new JSDOM(FIXTURE_DEMO_PAGE, { url: DEMO_URL });
    const win = dom.window as unknown as Window & typeof globalThis;
    const a = legacyInstance(dom.window.document, win);
    await flush();
    const b = legacyInstance(dom.window.document, win);
    for (let i = 0; i < 10; i += 1) await flush();
    // Both hit the cap: neither ever settles (the real code would loop forever).
    expect(a.remounts).toBe(50);
    expect(b.remounts).toBe(50);
    // Never more than one host with the shared id: two builds can never be visible together.
    expect(dom.window.document.querySelectorAll(`#${OLD_SHARED_ID}`).length).toBe(1);
    a.stop();
    b.stop();
  });

  it("the ≤1.3.0 Panel class itself removes another build's host carrying the shared id", () => {
    const dom = new JSDOM(FIXTURE_DEMO_PAGE, { url: DEMO_URL });
    const doc = dom.window.document;
    const other = doc.createElement("div");
    other.id = OLD_SHARED_ID;
    doc.body.appendChild(other);
    const p = new Panel(doc, {} as never);
    p.mount();
    // Recorded at HEAD 2db177e (1.3.0-dev): the foreign host was removed. This assertion is flipped by the 1.3.1 fix.
    expect(other.isConnected).toBe(false);
  });
});
