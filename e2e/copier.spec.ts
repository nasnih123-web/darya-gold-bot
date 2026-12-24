/**
 * 1.3 TRADE COPIER — real-Chromium E2E with TWO separate browser instances (two persistent contexts = two
 * profiles, each with its own copy of the extension) and the REAL local relay, against the LOCAL FIXTURE page
 * under the test-only host mapping. The owner's manual trade in the leader browser must be copied by the
 * follower browser with identical units / TP / SL, and closed when the leader closes it.
 *
 * Every result is "FIXTURE / real Chromium": the real DaryaGold demo page and real demo accounts are NOT TESTED.
 */
import { expect, test, type Page } from "@playwright/test";
import { fx, launch, panelClick, panelOpen, panelText, until, type Harness } from "./harness";
import { startRelay, type StartedRelay } from "../copier-relay/src/relay";

const E2E = "dist-e2e";
const BROWSER = process.env["E2E_CHANNEL"] === "msedge" ? "real Microsoft Edge" : "real Chromium";
const L = `FIXTURE/${BROWSER}/copier`;

/** Step log (shows in the CI log where a run stalls) + bounded actions: the harness contexts get a 20 s default timeout. */
const step = (t: string) => console.log(`[copier e2e] ${new Date().toISOString()} ${t}`);
async function launchBounded(): Promise<Harness> {
  const h = await launch(E2E);
  h.ctx.setDefaultTimeout(20_000);
  h.page.setDefaultTimeout(20_000);
  return h;
}

async function popup(h: Harness): Promise<Page> {
  const id = new URL(h.sw.url()).host;
  const p = await h.ctx.newPage();
  p.setDefaultTimeout(20_000);
  await p.goto(`chrome-extension://${id}/popup.html`);
  return p;
}

async function setRole(p: Page, role: "LEADER" | "FOLLOWER", code: string, tpsl: boolean) {
  await p.selectOption(".copier-role", role);
  await p.fill(".copier-code", code);
  if (tpsl) await p.check(".copier-tpsl");
  await p.click("text=ذخیرهٔ نقش و کد");
}

const storage = async (h: Harness, key: string): Promise<unknown> =>
  h.sw.evaluate(async (k) => {
    const r = await chrome.storage.local.get(k);
    const env = r[k] as { data?: unknown } | undefined;
    return env?.data ?? null;
  }, key);

/** Follower-side calibration by the owner: auto-suggest, pick «حد سود»/«حد ضرر», pick the row «بستن» on a manual trade, close it. */
async function calibrateFollower(h: Harness) {
  await until(async () => (await panelText(h)).includes("ربات تأخیر مظنه"), 15_000);
  await panelOpen(h, "کالیبراسیون عناصر خواندنی");
  await panelClick(h, "پیشنهاد خودکار");
  await until(async () => (await panelText(h)).includes("پیشنهاد خودکار: پذیرفته"), 15_000);
  step("follower: pick «حد سود» / «حد ضرر» inputs");
  // The owner's pick click is delivered ON the input element (the extension panel may overlap it in CI fonts).
  await panelClick(h, "ورودی «حد سود»");
  await h.page.locator(".tp-in").dispatchEvent("click");
  await h.page.waitForTimeout(400);
  await panelClick(h, "ورودی «حد ضرر»");
  await h.page.locator(".sl-in").dispatchEvent("click");
  await h.page.waitForTimeout(400);
  step("follower: manual trade + pick row close");
  await h.page.click(".tab[data-tab='open']");
  await h.page.fill("#fx-volume", "1");
  await h.page.click(".btn-buy");
  await until(async () => (await fx(h)).open.length === 1, 10_000);
  await panelClick(h, "بستن معامله در ردیف «معاملات باز»");
  await h.page.click(".row-close");
  await until(async () => (await panelText(h)).includes("دکمهٔ بستن معامله در ردیف «معاملات باز» کالیبره شد"), 10_000);
  await h.page.click(".row-close");
  await until(async () => (await fx(h)).blocked === 0 && (await fx(h)).open.length === 0, 10_000);
  // the owner clears the order card again
  await h.page.fill(".tp-in", "");
  await h.page.fill(".sl-in", "");
}

test.describe.configure({ mode: "serial" });

test(`${L}: leader's manual trade (SELL 3, TP/SL) is copied once by the follower browser with identical units/TP/SL, confirmed by the blocked amount, then closed when the leader closes; latency logged (FIXTURE)`, async () => {
  let relay: StartedRelay | null = null;
  const leader = await launchBounded();
  const follower = await launchBounded();
  try {
    relay = await startRelay({});
    step("calibrate follower");
    await calibrateFollower(follower);
    await leader.page.click(".tab[data-tab='open']");
    const lp = await popup(leader);
    const fp = await popup(follower);
    await setRole(lp, "LEADER", relay.code, false);
    await setRole(fp, "FOLLOWER", relay.code, true);
    step("roles saved; waiting for both browsers on the relay");
    expect(await until(async () => relay!.hub.connected("LEADER") && relay!.hub.connected("FOLLOWER"), 20_000)).toBe(true);
    // the leader popup shows the pairing code for the second browser
    await expect(lp.locator(".copier-code-show")).toHaveText(relay.code);
    // arm the follower (typed acknowledgement) — pre-flight: flat, سریع, یک واحدی, calibrated
    await fp.fill(".copier-ack", "کپی دمو");
    await fp.click("text=بررسی پیش‌پرواز و فعال‌سازی کپی");
    expect(await until(async () => ((await storage(follower, "dg.copier.follower.v1")) as { status?: string } | null)?.status === "READY", 15_000)).toBe(true);
    await expect(fp.locator(".copier-follower")).toContainText("آماده", { timeout: 10_000 });

    step("follower READY; owner trades in the leader browser");
    // The OWNER trades by hand in the leader browser.
    await leader.page.fill("#fx-volume", "3");
    await leader.page.fill(".tp-in", "52600");
    await leader.page.fill(".sl-in", "52800");
    await leader.page.click(".btn-sell");
    expect(await until(async () => (await fx(follower)).open.length === 1, 20_000, 100)).toBe(true);
    let f = await fx(follower);
    expect(f.sellClicks).toBe(1);
    expect(f.buyClicks).toBe(1); // the owner's manual calibration trade only
    const last = f.log[f.log.length - 1] as { ev: string; side: string; vol: number; tp: string; sl: string };
    expect(last).toMatchObject({ ev: "order", side: "SELL", vol: 3, tp: "52600", sl: "52800" });
    expect(await until(async () => ((await storage(follower, "dg.copier.follower.v1")) as { copies?: { state: string }[] }).copies?.[0]?.state === "OPEN", 10_000)).toBe(true);

    step("copy open confirmed; owner closes in the leader browser");
    // The owner closes by hand in the leader browser (click delivered on the row button: in CI fonts the panel overlay can cover it).
    await leader.page.locator(".row-close").dispatchEvent("click");
    expect(await until(async () => (await fx(follower)).open.length === 0 && (await fx(follower)).blocked === 0, 20_000, 100)).toBe(true);
    f = await fx(follower);
    expect(f.rowCloseClicks).toBe(2); // calibration: pick swallowed (0) + owner close (1); copy close (1)
    expect(f.denied).toEqual([]);
    const lf = await fx(leader);
    expect(lf.buyClicks + lf.sellClicks).toBe(1); // only the owner's click — the extension never clicks the leader page
    expect(lf.rowCloseClicks).toBe(1);
    expect(await until(async () => ((await storage(follower, "dg.copier.follower.v1")) as { cyclesOk?: number }).cyclesOk === 1, 10_000)).toBe(true);

    const lat = (await storage(follower, "dg.copier.latency.v1")) as { kind: string; result: string; label: string; timing: Record<string, number | null> }[];
    expect(lat.map((r) => `${r.kind}:${r.result}:${r.label}`)).toEqual(["OPEN:CONFIRMED:FIXTURE", "CLOSE:CONFIRMED:FIXTURE"]);
    const d = (r: (typeof lat)[number], a: string, b: string) => Math.round(((r.timing[b] ?? NaN) - (r.timing[a] ?? NaN)) * 100) / 100;
    const rows = lat.map((r) => ({ kind: r.kind, detectToClickMs: d(r, "leaderDetectMs", "followerClickMs"), relayHoldMs: d(r, "relayInMs", "relayOutMs"), clickToConfirmMs: d(r, "followerClickMs", "followerConfirmMs"), detectToConfirmMs: d(r, "leaderDetectMs", "followerConfirmMs") }));
    console.log(`COPIER LATENCY (${L}; fixture server answers after 400 ms): ${JSON.stringify(rows)}`);
    for (const r of rows) expect(r.detectToClickMs).toBeGreaterThanOrEqual(0);
    // the leader browser received the ACKs too
    expect(await until(async () => (((await storage(leader, "dg.copier.latency.v1")) as unknown[] | null) ?? []).length >= 2, 10_000)).toBe(true);
    const link = (await storage(leader, "dg.copier.link.v1")) as { halt: unknown };
    expect(link.halt).toBeNull();
  } finally {
    await relay?.close();
    await leader.close();
    await follower.close();
  }
});

test(`${L}: relay closed ⇒ the leader's trade is NOT copied, the leader popup shows a loud halt; the follower never clicks`, async () => {
  const relay = await startRelay({});
  const leader = await launchBounded();
  const follower = await launchBounded();
  try {
    await calibrateFollower(follower);
    await leader.page.click(".tab[data-tab='open']");
    const lp = await popup(leader);
    const fp = await popup(follower);
    await setRole(lp, "LEADER", relay.code, false);
    await setRole(fp, "FOLLOWER", relay.code, true);
    expect(await until(async () => relay.hub.connected("LEADER") && relay.hub.connected("FOLLOWER"), 20_000)).toBe(true);
    await fp.fill(".copier-ack", "کپی دمو");
    await fp.click("text=بررسی پیش‌پرواز و فعال‌سازی کپی");
    expect(await until(async () => ((await storage(follower, "dg.copier.follower.v1")) as { status?: string } | null)?.status === "READY", 15_000)).toBe(true);
    await relay.close();
    await leader.page.waitForTimeout(500);
    const before = await fx(follower);
    await leader.page.fill("#fx-volume", "1");
    await leader.page.click(".btn-buy");
    await expect(lp.locator(".copier-halt")).toBeVisible({ timeout: 15_000 });
    await follower.page.waitForTimeout(1500);
    const after = await fx(follower);
    expect(after.buyClicks + after.sellClicks).toBe(before.buyClicks + before.sellClicks);
    expect(after.open.length).toBe(0);
  } finally {
    await leader.close();
    await follower.close();
  }
});
