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
import { ContentApp } from "../extension/content/app";
import { hostIdFor, LEGACY_HOST_ID, otherDgPanels, isExtensionOwned } from "../extension/content/page-reader";
import { EXT_VERSION } from "../extension/version";
import { MemoryBackend, TypedStore } from "../storage/kv";
import { MemoryExecRepo, MemoryExecStore } from "../storage/exec-repo";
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

});

/** A 1.3.1 content script: the production ContentApp with a per-instance key (as main.ts builds it). */
function newApp(dom: JSDOM, key: string) {
  return new ContentApp({ doc: dom.window.document, win: dom.window as unknown as Window, send: async () => ({ ok: true }), kv: new TypedStore(new MemoryBackend()), heartbeatMs: 60_000, execRepo: new MemoryExecRepo(new MemoryExecStore()), instanceKey: key });
}
const ticks = async (n = 10) => {
  for (let i = 0; i < n; i += 1) await flush();
};
const panelText = (app: ContentApp) => app.panel.shadowForTests?.textContent ?? "";
const WARN = "نسخه‌ی قدیمی‌تر افزونه هم فعال است؛ آن را حذف یا غیرفعال کنید";

describe("1.3.1 fix: per-instance host id, never touch another build, observe-only while one is active", () => {
  it("host id carries the version and the instance key; the panel header shows the version", async () => {
    const dom = new JSDOM(FIXTURE_DEMO_PAGE, { url: DEMO_URL });
    const app = newApp(dom, `${EXT_VERSION}-abcdefgh-0011aabb`);
    await app.init();
    const host = app.panel.hostElement!;
    expect(host.id).toBe(hostIdFor(`${EXT_VERSION}-abcdefgh-0011aabb`));
    expect(host.id).toContain(EXT_VERSION.replace(/\./g, "-"));
    expect(host.getAttribute("data-dg-ext-version")).toBe(EXT_VERSION);
    expect(panelText(app)).toContain(`نسخهٔ ${EXT_VERSION}`);
    expect(panelText(app)).not.toContain(WARN);
    expect(app.conflictFa()).toBeNull();
    await app.dispose();
  });

  it("owner's case: 1.2.0 + 1.2.1 loaded first, then 1.3.1 — the new panel mounts and stays, shows the Persian warning, is observe-only, and never touches the old panels", async () => {
    const dom = new JSDOM(FIXTURE_DEMO_PAGE, { url: DEMO_URL });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window & typeof globalThis;
    const a = legacyInstance(doc, win);
    await flush();
    const b = legacyInstance(doc, win);
    await ticks();
    const legacyHost = doc.getElementById(LEGACY_HOST_ID);
    expect(legacyHost).not.toBeNull();
    const removed: Node[] = [];
    new dom.window.MutationObserver((rs) => rs.forEach((r) => removed.push(...Array.from(r.removedNodes)))).observe(doc.body, { childList: true });
    const app = newApp(dom, `${EXT_VERSION}-newextid-01020304`);
    await app.init();
    await ticks(20);
    expect(app.panel.isMounted).toBe(true);
    expect(doc.querySelectorAll(`#${app.panel.hostId}`).length).toBe(1);
    // The new build removed nothing: the legacy host it found is still connected and untouched.
    expect(legacyHost!.isConnected).toBe(true);
    expect(removed).not.toContain(app.panel.hostElement);
    // Warning + observe-only.
    expect(panelText(app)).toContain(WARN);
    expect(app.conflictFa()).toContain("1.3.0 یا قدیمی‌تر");
    expect(app.actuator.readiness().join(" ")).toContain("حالت فقط‌مشاهده");
    expect(app.actuator.canAct).toBe(false);
    expect(app.actuator.copierReadiness().join(" ")).toContain("حالت فقط‌مشاهده");
    expect(app.actuator.clicks).toBe(0);
    // Owner removes/disables the old builds: their panels disappear ⇒ the conflict clears.
    a.stop();
    b.stop();
    for (const e of Array.from(doc.querySelectorAll(`#${LEGACY_HOST_ID}`))) e.remove();
    await ticks();
    expect(app.conflictFa()).toBeNull();
    expect(panelText(app)).not.toContain(WARN);
    expect(app.actuator.readiness().join(" ")).not.toContain("حالت فقط‌مشاهده");
    await app.dispose();
  });

  it("1.3.1 loaded FIRST, older builds after: the older builds' mount() (which removes only the shared old id) cannot remove the new panel", async () => {
    const dom = new JSDOM(FIXTURE_DEMO_PAGE, { url: DEMO_URL });
    const doc = dom.window.document;
    const win = dom.window as unknown as Window & typeof globalThis;
    const app = newApp(dom, `${EXT_VERSION}-first-aa`);
    await app.init();
    const a = legacyInstance(doc, win);
    await flush();
    const b = legacyInstance(doc, win);
    await ticks(20);
    expect(app.panel.isMounted).toBe(true);
    expect(panelText(app)).toContain(WARN);
    a.stop();
    b.stop();
    await app.dispose();
  });

  it("two 1.3.1 instances (two installed copies with different extension ids): both visible, each warns about the other, no remove/re-mount fight", async () => {
    const dom = new JSDOM(FIXTURE_DEMO_PAGE, { url: DEMO_URL });
    const doc = dom.window.document;
    let removals = 0;
    new dom.window.MutationObserver((rs) => rs.forEach((r) => (removals += r.removedNodes.length))).observe(doc.body, { childList: true });
    const x = newApp(dom, `${EXT_VERSION}-extidxxx-00000001`);
    const y = newApp(dom, `${EXT_VERSION}-extidyyy-00000002`);
    await x.init();
    await y.init();
    await ticks(20);
    expect(x.panel.hostId).not.toBe(y.panel.hostId);
    expect(x.panel.isMounted && y.panel.isMounted).toBe(true);
    expect(removals).toBe(0);
    expect(panelText(x)).toContain(WARN);
    expect(panelText(y)).toContain(WARN);
    expect(x.conflictFa()).toContain(EXT_VERSION);
    expect(otherDgPanels(doc, x.panel.hostElement)).toEqual([y.panel.hostElement]);
    await x.dispose();
    await ticks();
    expect(y.conflictFa()).toBeNull();
    await y.dispose();
  });

  it("another build's panel (any version) is treated as extension-owned: never read as site data", () => {
    const dom = new JSDOM(FIXTURE_DEMO_PAGE, { url: DEMO_URL });
    const doc = dom.window.document;
    for (const id of [LEGACY_HOST_ID, hostIdFor("1.3.1-dev-zz-11"), hostIdFor("9.9.9")]) {
      const h = doc.createElement("div");
      h.id = id;
      const inner = doc.createElement("span");
      h.appendChild(inner);
      doc.body.appendChild(h);
      expect(isExtensionOwned(inner)).toBe(true);
    }
  });

  it("the page removing the panel repeatedly cannot make the guard loop: re-attachments are bounded", async () => {
    const dom = new JSDOM(FIXTURE_DEMO_PAGE, { url: DEMO_URL });
    const doc = dom.window.document;
    const app = newApp(dom, `${EXT_VERSION}-bounded`);
    await app.init();
    const hostile = new dom.window.MutationObserver(() => app.panel.hostElement?.remove());
    hostile.observe(doc.body, { childList: true });
    app.panel.hostElement?.remove();
    await ticks(50);
    hostile.disconnect();
    // Terminated (the test finished) and the panel did not loop forever.
    expect(app.panel.isMounted).toBe(false);
    await app.dispose();
  });
});

