/**
 * Popup section (1.2): the owner's additional sites (observation + dry run only).
 * "Add this site" asks Chrome for host permission for THAT origin only (chrome.permissions.request, a user
 * gesture in the popup), stores the site, and injects the observation-only script into the current tab.
 * Removing a site deletes it and gives the permission back. DaryaGold has its own built-in adapter and
 * cannot be added here. No site added here can ever be clicked by the extension.
 */
import { newGenericSite, SITES_KEYS } from "../../sites/registry";
import { isGenericSiteConfig, type GenericSiteConfig } from "../../sites/generic-adapter";
import { GENERIC_SCRIPT_FILE, matchFor } from "../background/site-scripts";

const get = async <T>(k: string): Promise<T | undefined> => (await chrome.storage.local.get(k))[k] as T | undefined;
const set = (k: string, v: unknown) => chrome.storage.local.set({ [k]: v });

async function sites(): Promise<GenericSiteConfig[]> {
  const v = await get<unknown>(SITES_KEYS.sites);
  return Array.isArray(v) ? v.filter(isGenericSiteConfig) : [];
}

export async function renderSites(root: HTMLElement): Promise<void> {
  const list = await sites();
  // The active tab is read BEFORE the click so that permissions.request runs directly in the user gesture.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  root.replaceChildren();
  const h = document.createElement("b");
  h.textContent = "سایت‌های دیگر (فقط مشاهده و اندازه‌گیری تأخیر؛ بدون کلید و بدون کلیک)";
  root.appendChild(h);
  const msg = document.createElement("small");
  for (const s of list) {
    const row = document.createElement("form");
    const t = document.createElement("div");
    t.textContent = `${s.labelFa} — ${s.origin}${s.pathPrefix ? s.pathPrefix : ""}`;
    const cost = document.createElement("input");
    cost.type = "number";
    cost.step = "any";
    cost.min = "0";
    cost.placeholder = "هزینهٔ رفت‌وبرگشت (واحد قیمت سایت) — برای سیگنال آزمایشی";
    if (s.roundTripCost !== null) cost.setAttribute("value", String(s.roundTripCost));
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "ذخیرهٔ هزینه";
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = "حذف سایت";
    row.append(t, cost, save, del);
    row.addEventListener("submit", (e) => {
      e.preventDefault();
      const v = cost.value.trim() === "" ? null : Number(cost.value);
      const next = list.map((x) => (x.origin === s.origin ? { ...x, roundTripCost: v !== null && Number.isFinite(v) && v >= 0 ? v : null } : x));
      void set(SITES_KEYS.sites, next).then(() => renderSites(root));
    });
    del.addEventListener("click", () => {
      void set(SITES_KEYS.sites, list.filter((x) => x.origin !== s.origin))
        .then(() => chrome.permissions.remove({ origins: [matchFor(s.origin)] }))
        .then(() => renderSites(root));
    });
    root.appendChild(row);
  }
  const add = document.createElement("form");
  const label = document.createElement("input");
  label.type = "text";
  label.placeholder = "نام دلخواه برای این سایت";
  const prefix = document.createElement("input");
  prefix.type = "text";
  prefix.placeholder = "پیشوند مسیر (اختیاری، مثل /trade)";
  const btn = document.createElement("button");
  btn.type = "submit";
  btn.textContent = "افزودن سایتِ همین زبانه";
  add.append(label, prefix, btn);
  add.addEventListener("submit", (e) => {
    e.preventDefault();
    const r = newGenericSite(tab?.url ?? "", label.value, Date.now(), prefix.value.trim());
    if (!r.ok) {
      msg.textContent = r.reasonFa;
      return;
    }
    // Called synchronously inside the user gesture: Chrome shows its own prompt for this ONE origin.
    const ask = chrome.permissions.request({ origins: [matchFor(r.site.origin)] });
    void (async () => {
      const granted = await ask;
      if (!granted) {
        msg.textContent = "اجازهٔ دسترسی به این سایت داده نشد؛ چیزی اضافه نشد.";
        return;
      }
      await set(SITES_KEYS.sites, [...list.filter((x) => x.origin !== r.site.origin), r.site]);
      if (tab?.id !== undefined) await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [GENERIC_SCRIPT_FILE] }).catch(() => undefined);
      msg.textContent = "اضافه شد. در صفحهٔ سایت روی «انتخاب قیمت» بزنید و عدد قیمت را انتخاب کنید.";
      await renderSites(root);
    })();
  });
  root.append(add, msg);
}
