/**
 * 1.3.1 multi-install E2E (FIXTURE page, real Chromium / Edge): several DaryaGold-bot builds' content
 * scripts on the same page. The real DaryaGold page and the owner's real Chrome/Windows profile are NOT TESTED.
 *  - dist + e2e/legacy-ext (TEST-ONLY simulator of the 1.2.0 … 1.3.0 panel host logic, shared id);
 *  - dist + a second copy of dist in another folder (two unpacked copies ⇒ two extension ids).
 */
import { expect, test } from "@playwright/test";
import { cpSync, rmSync } from "node:fs";
import { launch, panelText, until } from "./harness";

const BROWSER = process.env["E2E_CHANNEL"] === "msedge" ? "real Microsoft Edge" : "real Chromium";
const L = `FIXTURE/${BROWSER}`;
const WARN = "نسخه‌ی قدیمی‌تر افزونه هم فعال است";

test(`${L}: new build + legacy-build simulator on one page — both panels present, the new one warns and is observe-only, the legacy host is untouched`, async () => {
  const h = await launch("dist", "", ["e2e/legacy-ext"]);
  try {
    await until(async () => (await h.page.evaluate(() => document.documentElement.getAttribute("data-e2e-legacy-loaded"))) === "1", 15_000);
    expect(await until(async () => (await panelText(h)).includes(WARN), 20_000)).toBe(true);
    const ids = await h.page.evaluate(() => Array.from(document.querySelectorAll('[id^="dg-bot-host-"], #dg-latency-bot-host')).map((e) => e.id));
    expect(ids).toContain("dg-latency-bot-host");
    expect(ids.filter((i) => i.startsWith("dg-bot-host-")).length).toBe(1);
    const t = await panelText(h);
    expect(t).toContain("حالت فقط‌مشاهده");
    // Stable for 3 s: no remove/re-mount fight, the legacy host is still the same element.
    await h.page.evaluate(() => ((window as unknown as { __legacy: Element | null }).__legacy = document.getElementById("dg-latency-bot-host")));
    await h.page.waitForTimeout(3_000);
    expect(await h.page.evaluate(() => document.getElementById("dg-latency-bot-host") === (window as unknown as { __legacy: Element | null }).__legacy)).toBe(true);
    expect(await h.page.evaluate(() => document.querySelectorAll('[id^="dg-bot-host-"]').length)).toBe(1);
  } finally {
    await h.close();
  }
});

test(`${L}: two unpacked copies of this build (two extension ids) — two panels, each warns, no fight`, async () => {
  const copy = "artifacts/e2e-second-copy";
  rmSync(copy, { recursive: true, force: true });
  cpSync("dist", copy, { recursive: true });
  const h = await launch("dist", "", [copy]);
  try {
    expect(await until(async () => (await h.page.evaluate(() => document.querySelectorAll('[id^="dg-bot-host-"]').length)) === 2, 20_000)).toBe(true);
    expect(await until(async () => (await panelText(h)).includes(WARN), 20_000)).toBe(true);
    const before = await h.page.evaluate(() => Array.from(document.querySelectorAll('[id^="dg-bot-host-"]')).map((e) => e.id).sort());
    await h.page.waitForTimeout(3_000);
    const after = await h.page.evaluate(() => Array.from(document.querySelectorAll('[id^="dg-bot-host-"]')).map((e) => e.id).sort());
    expect(after).toEqual(before);
    expect(new Set(after).size).toBe(2);
  } finally {
    await h.close();
    rmSync(copy, { recursive: true, force: true });
  }
});
