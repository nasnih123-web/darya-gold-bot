/**
 * Popup section: API keys of real-time sources and the FX model choice (1.1 remediation §3, §4, §17).
 *
 * Why the POPUP and not the injected panel: the panel lives inside daryagold.com's page, where the
 * site's own scripts can observe keystrokes; the popup is an extension page no website can read.
 * Keys are stored in chrome.storage.local only (never in the repository, logs, exports or messages to
 * the page); this UI shows only whether a key is present. Saving or clearing a key restarts that
 * provider (service worker listens to storage changes).
 */
import { DEFAULT_FX_CONFIG, FEED_KEYS, type FxConfig, type SourceKeys } from "../background/feeds";
import { FX_TYPE_FA, type FxRateType, type FxSide } from "../../core/market-data/fx/fx-rate";

const get = async <T>(k: string): Promise<T | undefined> => (await chrome.storage.local.get(k))[k] as T | undefined;
const set = (k: string, v: unknown) => chrome.storage.local.set({ [k]: v });

export async function renderSources(root: HTMLElement): Promise<void> {
  const keys = (await get<SourceKeys>(FEED_KEYS.sourceKeys)) ?? {};
  const fx: FxConfig = { ...DEFAULT_FX_CONFIG, ...((await get<FxConfig>(FEED_KEYS.fxConfig)) ?? {}) };
  root.replaceChildren();
  const h = document.createElement("b");
  h.textContent = "منابع لحظه‌ای (کلیدها فقط در همین مرورگر ذخیره می‌شوند)";
  root.appendChild(h);
  const row = (label: string, id: keyof SourceKeys, note: string) => {
    const f = document.createElement("form");
    f.className = "keyrow";
    const l = document.createElement("div");
    l.textContent = `${label}: ${keys[id] ? "کلید ثبت شده است" : "کلیدی ثبت نشده"}`;
    const inp = document.createElement("input");
    inp.type = "text";
    inp.autocomplete = "off";
    inp.spellcheck = false;
    inp.className = "secret";
    inp.placeholder = "کلید API را اینجا وارد کنید (در چت نفرستید)";
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "ذخیره";
    const clear = document.createElement("button");
    clear.type = "button";
    clear.textContent = "حذف کلید";
    const small = document.createElement("small");
    small.textContent = note;
    f.append(l, inp, save, clear, small);
    f.addEventListener("submit", (e) => {
      e.preventDefault();
      const v = inp.value.trim();
      if (!v) return;
      void set(FEED_KEYS.sourceKeys, { ...keys, [id]: v }).then(() => renderSources(root));
    });
    clear.addEventListener("click", () => {
      const next = Object.fromEntries(Object.entries(keys).filter(([k]) => k !== id));
      void set(FEED_KEYS.sourceKeys, next).then(() => renderSources(root));
    });
    root.appendChild(f);
  };
  row("goldprice.dev (اشتراک Plus/Pro برای WebSocket)", "goldprice", "کلید در اولین پیام WebSocket ارسال می‌شود، نه در آدرس.");
  row("Tiingo FX (منبع دوم مستقل؛ پلن رایگان برای استفادهٔ شخصی)", "tiingo", "توکن در اولین پیام WebSocket ارسال می‌شود.");

  const fxBox = document.createElement("form");
  const t = document.createElement("div");
  t.textContent = "نرخ ارز مدل ارزش منصفانه (یک نوع؛ انواع نرخ هرگز با هم ترکیب نمی‌شوند):";
  const sel = document.createElement("select");
  const types: (FxRateType | "")[] = ["", "FREE_MARKET_CASH", "FREE_MARKET_FARDA", "SARAFI_MELLI", "NIMA_EXCHANGE_CENTER", "OFFICIAL_CBI", "USDT_EXCHANGE"];
  for (const ty of types) {
    const o = document.createElement("option");
    o.setAttribute("value", ty);
    o.textContent = ty ? FX_TYPE_FA[ty] : "هیچ (مدل بدون ارز — بدون سیگنال خودکار)";
    if ((fx.modelRateType ?? "") === ty) o.selected = true;
    sel.appendChild(o);
  }
  const side = document.createElement("select");
  for (const s of ["", "SELL", "BUY", "MID", "LAST_TRADE"] as (FxSide | "")[]) {
    const o = document.createElement("option");
    o.setAttribute("value", s);
    o.textContent = s || "هر سمت";
    if ((fx.modelSide ?? "") === s) o.selected = true;
    side.appendChild(o);
  }
  const wl = document.createElement("label");
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.checked = fx.wallexUsdtEnabled;
  wl.append(cb, " اتصال به WebSocket عمومی والکس برای نرخ تتر (USDT/تومان) — نرخ دلار نیست");
  const save = document.createElement("button");
  save.type = "submit";
  save.textContent = "ذخیرهٔ تنظیم ارز";
  fxBox.append(t, sel, side, wl, save);
  fxBox.addEventListener("submit", (e) => {
    e.preventDefault();
    const next: FxConfig = { modelRateType: (sel.value || null) as FxRateType | null, modelSide: (side.value || null) as FxSide | null, wallexUsdtEnabled: cb.checked };
    void set(FEED_KEYS.fxConfig, next).then(() => renderSources(root));
  });
  root.appendChild(fxBox);
}
