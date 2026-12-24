/**
 * Real-Chromium E2E (Playwright, unpacked extension) against the LOCAL FIXTURE page under the
 * test-only host mapping. Every result here is "FIXTURE / real Chromium". The real DaryaGold demo
 * page and the real demo account are NOT TESTED.
 *
 * dist-e2e = production build + a FIXTURE signal source (see e2e/entry/content-e2e.ts). Gates,
 * engine, DomPageActuator, panel and storage are the production code.
 */
import { expect, test } from "@playwright/test";
import { fx, launch, panelCheck, panelClick, panelOpen, panelText, panelType, setSignal, until, type Harness } from "./harness";

const E2E = "dist-e2e";
const BROWSER = process.env["E2E_CHANNEL"] === "msedge" ? "real Microsoft Edge" : "real Chromium";
const L = `FIXTURE/${BROWSER}`;
const STATE = (t: string) => /ماشین حالت: .*?\(([A-Z_]+)\)/.exec(t)?.[1] ?? "?";
const state = async (h: Harness) => STATE(await panelText(h));
const waitState = (h: Harness, s: string, ms = 40_000) => until(async () => (await state(h)) === s, ms);

/** Auto-suggest calibration, page volume 1, settings (manual volume 1, cooldown 0, margin semantics confirmed, optional owner declaration). */
async function setup(h: Harness, opts: { permission: boolean }) {
  await until(async () => (await panelText(h)).includes("ربات تأخیر مظنه"), 15_000);
  await panelOpen(h, "کالیبراسیون عناصر خواندنی");
  await panelClick(h, "پیشنهاد خودکار");
  await until(async () => (await panelText(h)).includes("پیشنهاد خودکار: پذیرفته 11"), 15_000);
  await h.page.fill("#fx-volume", "1"); // the user sets the volume on the site
  await panelOpen(h, "تنظیمات ریسک و حجم");
  await panelType(h, { label: "حجم دستی" }, "1");
  await panelType(h, { label: "دورهٔ آرامش" }, "0");
  await panelCheck(h, { label: "تأیید می‌کنم «وجه تضمین»" }, true);
  await panelCheck(h, { cls: "owner-permission" }, opts.permission);
  await panelClick(h, "ذخیرهٔ تنظیمات");
  await h.page.waitForTimeout(800);
}

/** The user opens a trade by hand, picks its row close button in the panel, then closes it by hand. */
async function calibrateClose(h: Harness) {
  await h.page.click(".btn-buy"); // manual trade by the user (not the bot)
  await until(async () => (await fx(h)).open.length === 1, 10_000);
  await h.page.click(".tab[data-tab='open']");
  // A pick on the PORTFOLIO «بستن» is rejected and never reaches the site.
  await panelOpen(h, "کالیبراسیون عناصر خواندنی");
  await panelClick(h, "بستن معامله در ردیف «معاملات باز»");
  await h.page.click(".pf-close");
  await h.page.waitForTimeout(500);
  expect(await panelText(h)).toContain("انتخاب دکمهٔ بستن معامله رد شد");
  await h.page.click(".row-close"); // still picking: accepted, and swallowed (the trade stays open)
  await until(async () => (await panelText(h)).includes("دکمهٔ بستن معامله در ردیف «معاملات باز» کالیبره شد"), 10_000);
  let f = await fx(h);
  expect(f.rowCloseClicks).toBe(0);
  expect(f.denied).toEqual([]);
  expect(f.open.length).toBe(1);
  await h.page.click(".row-close"); // the user closes the manual trade
  await until(async () => (await fx(h)).blocked === 0, 10_000);
  f = await fx(h);
  expect(f.open.length).toBe(0);
}

async function arm(h: Harness) {
  await panelClick(h, "اجرای خشک");
  expect(await waitState(h, "DRY_RUN")).toBe(true);
  await panelType(h, { cls: "ack" }, "دمو");
  await panelClick(h, "فعال‌سازی صریح اجرای خودکار در دمو");
}

test.describe.configure({ mode: "serial" });

test(`${L}: gate blocks without an explicit arm (dry run evaluates, never clicks); arming is refused without the owner declaration and without a calibrated close button`, async () => {
  const h = await launch(E2E);
  try {
    await setup(h, { permission: false });
    await setSignal(h, "sig-dry-1");
    await panelClick(h, "شروع پایش");
    expect(await waitState(h, "COLLECTING")).toBe(true);
    await panelClick(h, "اجرای خشک");
    expect(await waitState(h, "DRY_RUN")).toBe(true);
    await h.page.waitForTimeout(12_000); // two heartbeats with a live signal
    let f = await fx(h);
    expect(f.buyClicks + f.sellClicks + f.rowCloseClicks).toBe(0);
    // arm without the declaration and without the close button: refused
    await panelType(h, { cls: "ack" }, "دمو");
    await panelClick(h, "فعال‌سازی صریح اجرای خودکار در دمو");
    await h.page.waitForTimeout(1500);
    const t = await panelText(h);
    expect(STATE(t)).toBe("DRY_RUN");
    expect(t).toContain("فعال‌سازی دمو ممکن نیست");
    expect(t).toContain("اعلام مالک دربارهٔ اجازهٔ کتبی");
    expect(t).toContain("کالیبره نشده (بدون راه خروج، ورود ممنوع است)");
    await setSignal(h, "sig-dry-2");
    await h.page.waitForTimeout(6_000);
    f = await fx(h);
    expect(f.buyClicks + f.sellClicks + f.rowCloseClicks).toBe(0);
    expect(f.denied).toEqual([]);
  } finally {
    await h.close();
  }
});

test(`${L}: armed + all 10 conditions ⇒ ONE buy click, OPEN only after the blocked amount increases; close ONLY via the calibrated row button; back to DRY_RUN; denylist never clicked`, async () => {
  const h = await launch(E2E);
  try {
    await setup(h, { permission: true });
    await calibrateClose(h);
    await panelClick(h, "شروع پایش");
    expect(await waitState(h, "COLLECTING")).toBe(true);
    await arm(h);
    expect(await waitState(h, "ARMED_DEMO")).toBe(true);
    const before = await fx(h);
    await setSignal(h, "sig-open-1");
    expect(await until(async () => (await fx(h)).buyClicks === before.buyClicks + 1, 30_000)).toBe(true);
    // OPEN only once the page's blocked amount rose by volume × margin
    expect(await waitState(h, "OPEN")).toBe(true);
    let f = await fx(h);
    expect(f.blocked).toBe(2_300_000);
    expect(f.buyClicks).toBe(before.buyClicks + 1);
    expect(f.sellClicks).toBe(0);
    // the signal stays on the page: no second entry while a position is open
    await h.page.waitForTimeout(7_000);
    expect((await fx(h)).buyClicks).toBe(before.buyClicks + 1);
    // controlled close: exactly one click on the row button of THIS trade
    const rc = (await fx(h)).rowCloseClicks;
    await panelClick(h, "بستن کنترل‌شده");
    expect(await until(async () => (await fx(h)).rowCloseClicks === rc + 1, 20_000)).toBe(true);
    expect(await waitState(h, "DRY_RUN")).toBe(true); // afterClose default
    f = await fx(h);
    expect(f.blocked).toBe(0);
    expect(f.rowCloseClicks).toBe(rc + 1);
    expect(f.denied).toEqual([]);
    expect(await panelText(h)).toContain("بسته‌شدن از روی صفحه تأیید شد");
  } finally {
    await h.close();
  }
});

test(`${L}: an order with no page effect is NOT treated as open (blocked unchanged ⇒ phantom dropped, HALTED with lock); no automatic resend`, async () => {
  const h = await launch(E2E);
  try {
    // calibrate on the normal fixture first (the noeffect page cannot open a trade), then switch the page mode
    await setup(h, { permission: true });
    await calibrateClose(h);
    await h.page.goto("https://daryagold.com/market/demo/mazaneh?mode=noeffect");
    await until(async () => (await panelText(h)).includes("ربات تأخیر مظنه"), 15_000);
    await h.page.fill("#fx-volume", "1");
    await panelClick(h, "شروع پایش");
    expect(await waitState(h, "COLLECTING")).toBe(true);
    await arm(h);
    expect(await waitState(h, "ARMED_DEMO")).toBe(true);
    await setSignal(h, "sig-phantom-1");
    expect(await until(async () => (await fx(h)).buyClicks === 1, 30_000)).toBe(true);
    expect(await waitState(h, "OPEN_PENDING_CONFIRMATION", 10_000)).toBe(true);
    expect(await waitState(h, "HALTED", 40_000)).toBe(true);
    const t = await panelText(h);
    expect(t).toContain("ورود قبلی از روی صفحه تأیید نشد");
    await h.page.waitForTimeout(6_000);
    const f = await fx(h);
    expect(f.buyClicks).toBe(1); // never resent
    expect(f.blocked).toBe(0);
    expect(f.denied).toEqual([]);
  } finally {
    await h.close();
  }
});

test(`${L}: emergency stop with an open position locks new entries, keeps monitoring, still allows the controlled close, ends HALTED`, async () => {
  const h = await launch(E2E);
  try {
    await setup(h, { permission: true });
    await calibrateClose(h);
    await panelClick(h, "شروع پایش");
    expect(await waitState(h, "COLLECTING")).toBe(true);
    await arm(h);
    expect(await waitState(h, "ARMED_DEMO")).toBe(true);
    const b0 = (await fx(h)).buyClicks;
    await setSignal(h, "sig-em-1");
    expect(await waitState(h, "OPEN")).toBe(true);
    await panelClick(h, "توقف اضطراری");
    await h.page.waitForTimeout(1500);
    let t = await panelText(h);
    expect(t).toContain("توقف اضطراری فعال");
    expect(STATE(t)).toBe("OPEN"); // position kept and monitored
    await setSignal(h, "sig-em-2");
    await h.page.waitForTimeout(7_000);
    expect((await fx(h)).buyClicks).toBe(b0 + 1);
    const rc = (await fx(h)).rowCloseClicks;
    await panelClick(h, "بستن کنترل‌شده");
    expect(await until(async () => (await fx(h)).rowCloseClicks === rc + 1, 20_000)).toBe(true);
    expect(await waitState(h, "HALTED")).toBe(true);
    t = await panelText(h);
    expect(t).toContain("توقف اضطراری فعال");
    const f = await fx(h);
    expect(f.blocked).toBe(0);
    expect(f.buyClicks).toBe(b0 + 1);
    expect(f.denied).toEqual([]);
  } finally {
    await h.close();
  }
});

test(`${L}: a stored buy-button selector tampered to point at the portfolio «بستن» is never clicked`, async () => {
  const h = await launch(E2E);
  try {
    await setup(h, { permission: true });
    await calibrateClose(h);
    // tamper extension storage (simulates a corrupted/forged calibration)
    await h.sw.evaluate(async () => {
      const k = "dg.controls.v1";
      const cur = (await chrome.storage.local.get(k))[k] as { data: Record<string, unknown> };
      // TypedStore envelope: { v, data }
      await chrome.storage.local.set({ [k]: { ...cur, data: { ...cur.data, buyButton: { selector: ".pf-close", tag: "BUTTON", text: "خرید", rowSelector: null, pickedAtUtcMs: 1 } } } });
    });
    await h.page.reload();
    await until(async () => (await panelText(h)).includes("ربات تأخیر مظنه"), 15_000);
    await h.page.fill("#fx-volume", "1");
    await panelClick(h, "شروع پایش");
    await waitState(h, "COLLECTING");
    await panelClick(h, "اجرای خشک");
    await waitState(h, "DRY_RUN");
    await panelType(h, { cls: "ack" }, "دمو");
    await panelClick(h, "فعال‌سازی صریح اجرای خودکار در دمو");
    await h.page.waitForTimeout(1000);
    await setSignal(h, "sig-tamper-1");
    await h.page.waitForTimeout(12_000);
    const f = await fx(h);
    expect(f.denied).toEqual([]);
    expect(f.buyClicks).toBe(0); // fresh page after reload: the bot clicked nothing
    const t = await panelText(h);
    expect(t).toContain("دکمهٔ خرید (فقط ذخیره): کنترل پرتفو/لغو سفارش (فهرست ممنوع) — رد شد");
    expect(STATE(t)).not.toBe("OPEN");
  } finally {
    await h.close();
  }
});

test(`${L}: PRODUCTION build loads, mounts the panel only on the exact demo path, and has no signal path (page attribute ignored, zero clicks)`, async () => {
  const h = await launch("dist");
  try {
    await until(async () => (await panelText(h)).includes("ربات تأخیر مظنه"), 15_000);
    await setSignal(h, "sig-prod-1");
    await h.page.waitForTimeout(6_000);
    expect((await fx(h)).buyClicks).toBe(0);
    await h.page.goto("https://daryagold.com/market/mazaneh");
    await h.page.waitForTimeout(2_000);
    expect(await h.page.evaluate(() => document.querySelector('[id^="dg-bot-host-"]') === null)).toBe(true);
  } finally {
    await h.close();
  }
});

// Packaged ZIPs (unzipped by CI into the listed folders): each must load in real Chromium and mount the panel on the fixture.
for (const dir of (process.env["E2E_PACKAGES"] ?? "").split(",").filter(Boolean)) {
  test(`${L}: packaged extension loads — ${dir}`, async () => {
    const h = await launch(dir);
    try {
      expect(await until(async () => (await panelText(h)).includes("ربات تأخیر مظنه"), 15_000)).toBe(true);
      expect(h.sw.url()).toMatch(/^chrome-extension:\/\/[a-p]{32}\/background\.js$/);
      await h.page.waitForTimeout(3_000);
      expect((await fx(h)).buyClicks).toBe(0);
    } finally {
      await h.close();
    }
  });
}
