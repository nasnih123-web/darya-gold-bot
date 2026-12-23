/**
 * Popup section: API keys of real-time sources and the FX model choice (1.1 remediation §3, §4, §17).
 *
 * Why the POPUP and not the injected panel: the panel lives inside daryagold.com's page, where the
 * site's own scripts can observe keystrokes; the popup is an extension page no website can read.
 * Keys are stored in chrome.storage.local only (never in the repository, logs, exports or messages to
 * the page); this UI shows only whether a key is present. Saving or clearing a key restarts that
 * provider (service worker listens to storage changes).
 */
import { DEFAULT_FX_CONFIG, DEFAULT_SOURCE_TOGGLES, FEED_KEYS, type FeedsPublicStatus, type FxConfig, type SourceKeys, type SourceToggles } from "../background/feeds";
import { FX_TYPE_FA, type FxRateType, type FxSide } from "../../core/market-data/fx/fx-rate";

const get = async <T>(k: string): Promise<T | undefined> => (await chrome.storage.local.get(k))[k] as T | undefined;
const set = (k: string, v: unknown) => chrome.storage.local.set({ [k]: v });

export async function renderSources(root: HTMLElement): Promise<void> {
  const keys = (await get<SourceKeys>(FEED_KEYS.sourceKeys)) ?? {};
  const fx: FxConfig = { ...DEFAULT_FX_CONFIG, ...((await get<FxConfig>(FEED_KEYS.fxConfig)) ?? {}) };
  const tg: SourceToggles = { ...DEFAULT_SOURCE_TOGGLES, ...((await get<SourceToggles>(FEED_KEYS.sourceToggles)) ?? {}) };
  root.replaceChildren();
  const h = document.createElement("b");
  h.textContent = "منابع لحظه‌ای (کلیدها فقط در همین مرورگر ذخیره می‌شوند)";
  root.appendChild(h);
  // 1.2: key-less OKX XAU-USD index (owner switch; terms/jurisdiction are the owner's decision).
  const okxBox = document.createElement("label");
  okxBox.className = "toggle";
  const okxCb = document.createElement("input");
  okxCb.type = "checkbox";
  okxCb.checked = tg.okxIndex;
  okxBox.append(okxCb, " اونس لحظه‌ای بدون کلید: شاخص XAU-USD صرافی OKX (WebSocket عمومی، حدود ۰٫۲ ثانیه)");
  const okxNote = document.createElement("small");
  okxNote.textContent = "شاخص ترکیبی چند مرجع طلای نقد است (قیمت قابل‌معامله و bid/ask نیست). طبق توافق‌نامهٔ API صرافی OKX فقط برای استفادهٔ شخصی و غیرتجاری مجاز است و OKX برخی کشورها را محدود می‌کند؛ فقط اگر استفاده از آن برای شما مجاز است روشن کنید.";
  okxCb.addEventListener("change", () => void set(FEED_KEYS.sourceToggles, { ...tg, okxIndex: okxCb.checked }).then(() => renderSources(root)));
  root.append(okxBox, okxNote);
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
  row("طلاسنج (کلید رایگان از ربات تلگرام @taalasanj_bot)", "talasanj", "فقط مرجع نمایشی (حدود ۲۰ ثانیه): اونس، مظنهٔ تهران و «دلار تهران». کلید فقط در هدر Authorization فرستاده می‌شود. شرط استفادهٔ رایگان: ذکر منبع «قیمت‌ها از طلاسنج» که پنل نمایش می‌دهد.");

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

const fmt = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? "نامشخص" : x.toLocaleString("fa-IR", { maximumFractionDigits: d }));

/** 1.2: prominent live world-ounce box (read-only GET_FEEDS from the service worker every second). */
export function renderLiveOunce(root: HTMLElement, f: FeedsPublicStatus | null, nowMs: number): void {
  root.replaceChildren();
  const big = document.createElement("div");
  big.className = "ounce";
  const sub = document.createElement("small");
  const x = f?.xau;
  const e = x?.latest ?? null;
  if (!f || !x) {
    big.textContent = "اونس: —";
    sub.textContent = "وضعیت منابع از سرویس‌ورکر دریافت نشد";
  } else if (e) {
    big.textContent = `اونس جهانی: ${fmt(e.price)} دلار`;
    const age = e.publishedAtUtcMs === null ? null : (nowMs - e.publishedAtUtcMs) / 1000;
    const prov = x.providers.find((p) => p.sourceId === x.selected);
    sub.textContent = `${x.liveLabel ? "زنده" : "غیرزنده — " + (x.blocksFa.join("، ") || "نامشخص")} · منبع ${prov?.displayName ?? x.selected ?? "—"} · عمر ${age === null ? "نامشخص (بدون زمان انتشار)" : fmt(age, 1) + " ث"}`;
  } else {
    big.textContent = "اونس: —";
    sub.textContent = x.blocksFa.join("، ") || "هنوز قیمتی دریافت نشده";
  }
  root.append(big, sub);
  const r = f?.reference;
  if (r && r.state !== "OFF") {
    const ref = document.createElement("small");
    ref.textContent = `مرجع طلاسنج: اونس ${fmt(r.ounceUsd)} · مظنه ${fmt(r.mazanehToman, 0)} · «دلار تهران» ${fmt(r.usdToman, 0)} — `;
    const a = document.createElement("a");
    a.href = r.attribution.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = r.attribution.textFa;
    ref.appendChild(a);
    root.appendChild(ref);
  }
}
