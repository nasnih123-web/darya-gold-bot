/**
 * E2E harness: launches real Chromium with an unpacked extension, maps https://daryagold.com/** to
 * the LOCAL FIXTURE page and api.gold-api.com to a FIXTURE ounce quote (test-only host mapping via
 * Playwright request routing; nothing leaves the machine for those hosts). The extension panel
 * lives in a CLOSED shadow root, so it is driven through CDP (DOM.getDocument with pierce) and real
 * mouse/keyboard input at the element's on-screen box — the way a user would.
 */
import { chromium, type BrowserContext, type CDPSession, type Page, type Worker } from "@playwright/test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const DEMO_URL = "https://daryagold.com/market/demo/mazaneh";
const FIXTURE_HTML = readFileSync(resolve("e2e/fixture/mazaneh-demo.html"), "utf8");

export interface Harness {
  ctx: BrowserContext;
  page: Page;
  sw: Worker;
  cdp: CDPSession;
  ounceHits: () => number;
  close: () => Promise<void>;
}

export async function launch(extDir: string, query = "", extraExtDirs: readonly string[] = []): Promise<Harness> {
  // 1.3.1: extra unpacked extensions (multi-install E2E: a legacy-build simulator or a second copy of this build).
  const ext = [extDir, ...extraExtDirs].map((d) => resolve(d)).join(",");
  const ctx = await chromium.launchPersistentContext("", {
    // "chromium" = Playwright's Chromium with the new headless mode (extensions supported). E2E_CHANNEL=msedge tries installed Microsoft Edge.
    channel: process.env["E2E_CHANNEL"] ?? "chromium",
    headless: true,
    viewport: { width: 1500, height: 1000 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  let hits = 0;
  // FIXTURE ounce quote, always "just published" (G8 needs a FRESH source).
  await ctx.route("https://api.gold-api.com/**", (r) => {
    hits++;
    void r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ name: "Gold", price: 3600 + (hits % 3), symbol: "XAU", updatedAt: new Date().toISOString(), updatedAtReadable: "a few seconds ago" }) });
  });
  // Test-only host mapping: the exact demo URL serves the local fixture; anything else on the host is 404.
  await ctx.route("https://daryagold.com/**", (r) => {
    const u = new URL(r.request().url());
    if (u.pathname === "/market/demo/mazaneh" || u.pathname === "/market/mazaneh") void r.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: FIXTURE_HTML });
    else void r.fulfill({ status: 404, body: "not found (fixture)" });
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) sw = await ctx.waitForEvent("serviceworker", { timeout: 20_000 });
  const page = await ctx.newPage();
  await page.goto(DEMO_URL + query);
  const cdp = await ctx.newCDPSession(page);
  return { ctx, page, sw, cdp, ounceHits: () => hits, close: () => ctx.close() };
}

interface CdpNode {
  nodeId: number;
  backendNodeId: number;
  nodeType: number;
  nodeName: string;
  nodeValue: string;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: CdpNode[];
}

function textOf(n: CdpNode): string {
  if (n.nodeType === 3) return n.nodeValue;
  if (n.nodeName === "STYLE" || n.nodeName === "SCRIPT") return "";
  return [...(n.children ?? []), ...(n.shadowRoots ?? [])].map(textOf).join("");
}
const attr = (n: CdpNode, k: string): string | null => {
  const a = n.attributes ?? [];
  for (let i = 0; i < a.length; i += 2) if (a[i] === k) return a[i + 1] ?? "";
  return null;
};

async function panelRoot(h: Harness): Promise<CdpNode> {
  const { root } = (await h.cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as { root: CdpNode };
  let found: CdpNode | null = null;
  const walk = (n: CdpNode) => {
    if (found) return;
    if ((attr(n, "id") ?? "").startsWith("dg-bot-host-")) found = n;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) walk(c);
  };
  walk(root);
  if (!found) throw new Error("panel host not found");
  const sr = (found as CdpNode).shadowRoots?.[0];
  if (!sr) throw new Error("panel shadow root not reachable via CDP");
  return sr;
}

function all(n: CdpNode, pred: (x: CdpNode) => boolean, out: CdpNode[] = []): CdpNode[] {
  if (n.nodeType === 1 && pred(n)) out.push(n);
  for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) all(c, pred, out);
  return out;
}

/** Full visible text of the panel. */
export async function panelText(h: Harness): Promise<string> {
  return textOf(await panelRoot(h)).replace(/\s+/g, " ");
}

async function clickNode(h: Harness, n: CdpNode): Promise<void> {
  await h.cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: n.backendNodeId });
  const { model } = (await h.cdp.send("DOM.getBoxModel", { backendNodeId: n.backendNodeId })) as { model: { content: number[] } };
  const q = model.content;
  const x = ((q[0] ?? 0) + (q[2] ?? 0) + (q[4] ?? 0) + (q[6] ?? 0)) / 4;
  const y = ((q[1] ?? 0) + (q[3] ?? 0) + (q[5] ?? 0) + (q[7] ?? 0)) / 4;
  await h.page.mouse.click(x, y);
}

/**
 * The panel re-renders on its heartbeat; a node read from one DOM snapshot can be detached by the time
 * CDP scrolls to it. Retry the whole find-and-act with a FRESH snapshot (never a stale node) a few times.
 */
async function freshRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 4 || !/detached|Could not compute box model|No node with given id|Node with given id does not belong/i.test(String(e))) throw e;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

/** Clicks the first panel element of `tag` whose text starts with `prefix` (real mouse input). */
export async function panelClick(h: Harness, prefix: string, tag = "BUTTON"): Promise<void> {
  return freshRetry(() => panelClickOnce(h, prefix, tag));
}

async function panelClickOnce(h: Harness, prefix: string, tag: string): Promise<void> {
  const root = await panelRoot(h);
  const hits = all(root, (x) => x.nodeName === tag && textOf(x).replace(/\s+/g, " ").trim().startsWith(prefix));
  if (!hits.length) throw new Error(`panel ${tag} not found: ${prefix}`);
  const n = hits[0] as CdpNode;
  if (attr(n, "disabled") !== null) throw new Error(`panel ${tag} disabled: ${prefix}`);
  await clickNode(h, n);
}

/** Opens a collapsible panel section by its summary text prefix (no-op when already open). */
export async function panelOpen(h: Harness, summaryPrefix: string): Promise<void> {
  const root = await panelRoot(h);
  const sm = all(root, (x) => x.nodeName === "SUMMARY" && textOf(x).trim().startsWith(summaryPrefix))[0];
  if (!sm) throw new Error(`summary not found: ${summaryPrefix}`);
  const det = all(root, (x) => x.nodeName === "DETAILS" && (x.children ?? []).includes(sm))[0];
  if (det && attr(det, "open") !== null) return;
  await clickNode(h, sm);
}

/** Types into the panel input inside the label row whose text starts with `labelPrefix` (or an input with the class). */
export async function panelType(h: Harness, which: { label?: string; cls?: string }, text: string): Promise<void> {
  return freshRetry(() => panelTypeOnce(h, which, text));
}

async function panelTypeOnce(h: Harness, which: { label?: string; cls?: string }, text: string): Promise<void> {
  const root = await panelRoot(h);
  let input: CdpNode | undefined;
  if (which.cls) input = all(root, (x) => x.nodeName === "INPUT" && (attr(x, "class") ?? "").split(" ").includes(which.cls as string))[0];
  else {
    const row = all(root, (x) => x.nodeName === "LABEL" && textOf(x).trim().startsWith(which.label as string))[0];
    input = row ? all(row, (x) => x.nodeName === "INPUT")[0] : undefined;
  }
  if (!input) throw new Error(`panel input not found: ${JSON.stringify(which)}`);
  await clickNode(h, input);
  await h.page.keyboard.press("Control+A");
  await h.page.keyboard.press("Backspace");
  if (text) await h.page.keyboard.type(text);
}

/** Sets a checkbox (by class or label prefix) to the wanted state with a real click. */
export async function panelCheck(h: Harness, which: { label?: string; cls?: string }, want: boolean): Promise<void> {
  const root = await panelRoot(h);
  let box: CdpNode | undefined;
  if (which.cls) box = all(root, (x) => x.nodeName === "INPUT" && (attr(x, "class") ?? "").split(" ").includes(which.cls as string))[0];
  else {
    const row = all(root, (x) => x.nodeName === "LABEL" && textOf(x).trim().startsWith(which.label as string))[0];
    box = row ? all(row, (x) => x.nodeName === "INPUT")[0] : undefined;
  }
  if (!box) throw new Error(`checkbox not found: ${JSON.stringify(which)}`);
  const { object } = (await h.cdp.send("DOM.resolveNode", { backendNodeId: box.backendNodeId })) as { object: { objectId: string } };
  const { result } = (await h.cdp.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){return this.checked}", returnByValue: true })) as { result: { value: boolean } };
  if (result.value !== want) await clickNode(h, box);
}

/** Fixture state (page main world). */
export async function fx(h: Harness): Promise<{ buyClicks: number; sellClicks: number; rowCloseClicks: number; denied: string[]; blocked: number; open: unknown[]; portfolio: number; log: unknown[] }> {
  return h.page.evaluate(() => {
    const f = (window as unknown as { __fx: Record<string, unknown> }).__fx;
    return JSON.parse(JSON.stringify({ buyClicks: f["buyClicks"], sellClicks: f["sellClicks"], rowCloseClicks: f["rowCloseClicks"], denied: f["denied"], blocked: f["blocked"], open: f["open"], portfolio: f["portfolio"], log: f["log"] }));
  });
}

/** Puts a FIXTURE strategy signal on the page for the E2E build's test signal source. */
export async function setSignal(h: Harness, id: string, direction: "BUY" | "SELL" = "BUY", expectedNetLines = 30): Promise<void> {
  await h.page.evaluate(({ id, direction, expectedNetLines }) => {
    document.documentElement.setAttribute("data-e2e-signal", JSON.stringify({ id, direction, expectedNetLines, expiresAtUtcMs: Date.now() + 120_000 }));
  }, { id, direction, expectedNetLines });
}

export const until = async (fn: () => Promise<boolean>, ms = 30_000, step = 500): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return true;
    await new Promise((r) => setTimeout(r, step));
  }
  return false;
};
