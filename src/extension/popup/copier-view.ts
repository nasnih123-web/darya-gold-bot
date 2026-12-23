/**
 * Popup section (1.3.0-dev): TRADE COPIER between the owner's two DaryaGold DEMO accounts in two browsers.
 * Writes only the copier config / command keys of THIS browser's chrome.storage.local; the page and the
 * service worker react to them. Shows the relay link, the follower state, a LOUD halt alert, latency
 * statistics (labelled FIXTURE or DEMO) and the build locks. Nothing here touches a page.
 */
import { TypedStore, ChromeStorageBackend } from "../../storage/kv";
import { ARM_ACK, COPIER_KEYS, DEFAULT_COPIER_CONFIG, isCopierConfig, isLinkStatus, type CopierConfig, type CopierRoleSetting, type CycleRecord, type LinkStatus } from "../../core/copier/state";
import { isFollowerDoc, liveCopies, type FollowerDoc } from "../../core/copier/follower-policy";
import { summarize, type LatencyRecord, type Stat } from "../../core/copier/latency";
import { parsePairing } from "../../core/copier/pairing";
import { currentRealCopierLock, demoCopierLock, DEMO_CYCLES_SCHEMA, MIN_DEMO_CYCLES } from "../../core/copier/copier-lock";
import { compiledE2eFixtureUnlock, compiledPermissionRecord } from "../../core/execution/operational-lock";

const kv = new TypedStore(new ChromeStorageBackend());
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
};

const ROLE_FA: Readonly<Record<CopierRoleSetting, string>> = { OFF: "خاموش", LEADER: "حساب اصلی (رهبر — فقط مشاهده)", FOLLOWER: "حساب دوم (دنبال‌کننده — کپی می‌کند)" };
const STATE_FA: Readonly<Record<LinkStatus["state"], string>> = { OFF: "خاموش", BAD_CODE: "کد جفت‌سازی نامعتبر", CONNECTING: "در حال اتصال به رله…", AUTHED: "متصل به رلهٔ محلی", ERROR: "قطع" };
const FSTATUS_FA: Readonly<Record<FollowerDoc["status"], string>> = { OFF: "خاموش", NEEDS_PREFLIGHT: "منتظر بررسی پیش‌پرواز و فعال‌سازی", READY: "آماده — کپی فعال", BUSY: "در حال اجرای یک اقدام", HALTED: "متوقف" };

const fmt = (s: Stat) => (s.n === 0 ? "—" : `میانه ${s.median} / p95 ${s.p95} / بیشینه ${s.max} ms (n=${s.n})`);

export async function renderCopier(root: HTMLElement): Promise<void> {
  const cfg: CopierConfig = (await kv.read(COPIER_KEYS.config, isCopierConfig)) ?? DEFAULT_COPIER_CONFIG;
  root.replaceChildren();
  root.appendChild(el("b", "کپی معامله بین دو حساب خودتان (دو مرورگر روی یک کامپیوتر) — فقط دموی مظنه"));
  root.appendChild(el("small", "تأخیر کل واقعاً ده‌ها تا صدها میلی‌ثانیه به‌علاوهٔ زمان سرور دریاگلد است؛ «تأخیر صفر» یا «صدم ثانیه» تضمین‌شدنی نیست و قیمت پرشدن دو حساب ممکن است فرق کند. داشتن و هماهنگ‌کردن چند حساب ممکن است خلاف قوانین سایت باشد."));

  const form = el("form");
  const sel = el("select");
  for (const r of ["OFF", "LEADER", "FOLLOWER"] as const) {
    const o = el("option", ROLE_FA[r]);
    o.setAttribute("value", r);
    if (cfg.role === r) o.selected = true;
    sel.appendChild(o);
  }
  sel.className = "copier-role";
  const code = el("input");
  code.type = "text";
  code.className = "copier-code";
  code.placeholder = "کد جفت‌سازی از پنجرهٔ رله: DGC1-…";
  code.setAttribute("dir", "ltr");
  if (cfg.pairingCode) code.setAttribute("value", cfg.pairingCode);
  const tpsl = el("label", "", "toggle");
  const tpslBox = el("input");
  tpslBox.type = "checkbox";
  tpslBox.className = "copier-tpsl";
  tpslBox.checked = cfg.tpSlMeaningConfirmed;
  tpsl.append(tpslBox, document.createTextNode(" (حساب دوم) تأیید می‌کنم ورودی‌های «حد سود/حد ضرر» در «ثبت سفارش» همان سطح قیمتی را می‌گیرند که در ستون‌های «حد سود/حد ضرر» ردیف «معاملات باز» نمایش داده می‌شود (روی صفحهٔ دمو خودم دیده‌ام)."));
  const save = el("button", "ذخیرهٔ نقش و کد");
  save.type = "submit";
  form.append(el("div", "نقش این مرورگر:"), sel, code, tpsl, save);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const raw = code.value.trim();
    const p = raw ? parsePairing(raw) : null;
    const next: CopierConfig = { role: sel.value as CopierRoleSetting, pairingCode: p ? raw.toUpperCase().replace(/\s+/g, "") : null, tpSlMeaningConfirmed: tpslBox.checked };
    void kv.write(COPIER_KEYS.config, next).then(() => renderCopier(root));
  });
  root.appendChild(form);

  if (cfg.role === "LEADER" && cfg.pairingCode) {
    root.appendChild(el("div", "این کد را در پنجرهٔ افزونهٔ مرورگر دوم وارد کنید:"));
    root.appendChild(el("pre", cfg.pairingCode, "copier-code-show"));
  }

  if (cfg.role === "FOLLOWER") {
    const arm = el("form");
    const ack = el("input");
    ack.type = "text";
    ack.className = "copier-ack";
    ack.placeholder = `برای فعال‌سازی بنویسید: ${ARM_ACK}`;
    const go = el("button", "بررسی پیش‌پرواز و فعال‌سازی کپی");
    go.type = "submit";
    const reset = el("button", "بازنشانی پس از توقف");
    reset.type = "button";
    arm.append(ack, go, reset);
    arm.addEventListener("submit", (e) => {
      e.preventDefault();
      void kv.write(COPIER_KEYS.command, { cmd: "ARM", atMs: Date.now(), ack: ack.value.trim() });
    });
    reset.addEventListener("click", () => void kv.write(COPIER_KEYS.command, { cmd: "RESET", atMs: Date.now() }));
    root.appendChild(arm);
  }

  const status = el("div", "", "copier-status");
  root.appendChild(status);
  const tick = async () => {
    const link = (await kv.read(COPIER_KEYS.link, isLinkStatus)) ?? null;
    const f = await kv.read(COPIER_KEYS.follower, isFollowerDoc);
    const lat = (await kv.read(COPIER_KEYS.latency, (x: unknown): x is LatencyRecord[] => Array.isArray(x))) ?? [];
    const cycles = (await kv.read(COPIER_KEYS.cycles, (x: unknown): x is CycleRecord[] => Array.isArray(x))) ?? [];
    renderStatus(status, cfg, link, f, lat, cycles);
  };
  await tick();
  setInterval(() => void tick(), 700);
}

function renderStatus(root: HTMLElement, cfg: CopierConfig, link: LinkStatus | null, f: FollowerDoc | null, lat: LatencyRecord[], cycles: CycleRecord[]): void {
  root.replaceChildren();
  const halt = link?.halt ?? (cfg.role === "FOLLOWER" ? f?.halt : null) ?? null;
  if (halt) {
    const box = el("div", "", "copier-halt");
    box.setAttribute("style", "background:#7f1010;color:#fff;border:2px solid #ff5252;border-radius:8px;padding:8px;margin:6px 0;font-size:14px");
    box.append(el("b", "⛔ کپی متوقف شد — هیچ کلیک دیگری انجام نمی‌شود"), el("div", halt.reasonFa), el("small", `کد: ${halt.code}`));
    root.appendChild(box);
  }
  if (cfg.role !== "OFF") {
    root.appendChild(el("div", `رله: ${link ? STATE_FA[link.state] : "—"}${link?.state === "AUTHED" ? (link.peer ? " — مرورگر دیگر وصل است" : " — مرورگر دیگر هنوز وصل نیست") : ""}${link?.rttMs != null ? ` — رفت‌وبرگشت تا رله ${link.rttMs} ms` : ""}`, "copier-link"));
    root.appendChild(el("div", `زبانه‌های دموی مظنه با این نقش: ${link?.pageTabs ?? 0} (باید دقیقاً ۱ باشد)`));
    if (link?.lastErrorFa && !halt) root.appendChild(el("div", link.lastErrorFa, "warn"));
    if (link?.lastEventFa) root.appendChild(el("small", `آخرین رویداد: ${link.lastEventFa}`));
  }
  if (cfg.role === "FOLLOWER" && f) {
    root.appendChild(el("div", `حساب دوم: ${FSTATUS_FA[f.status]} — چرخه‌های کامل موفق: ${f.cyclesOk}`, "copier-follower"));
    if (f.preflightFa?.length) for (const r of f.preflightFa) root.appendChild(el("div", `• ${r}`, "warn"));
    const live = liveCopies(f);
    if (live.length) root.appendChild(el("small", `کپی‌های باز: ${live.map((c) => `${c.facts.side === "BUY" ? "خرید" : "فروش"} ${c.facts.volume} (${c.state})`).join("، ")}`));
  }
  if (lat.length) {
    const labels = [...new Set(lat.map((r) => r.label))].join("/");
    const s = summarize(lat);
    const pre = el("pre", [`تأخیر اندازه‌گیری‌شده (${labels}) — فقط زنجیرهٔ کپی، بدون زمان سرور دریاگلد پیش از «تشخیص»:`, `تشخیص حساب اصلی ← کلیک حساب دوم: ${fmt(s.detectToClick)}`, `کلیک ← تأیید با «پرتفوی مسدود»: ${fmt(s.clickToConfirm)}`, `تشخیص ← تأیید: ${fmt(s.detectToConfirm)}`, `نگه‌داشت در رله: ${fmt(s.relayHold)}`].join("\n"), "copier-latency");
    root.appendChild(pre);
  }
  const demo = demoCopierLock({ record: compiledPermissionRecord(), e2eFixtureUnlock: compiledE2eFixtureUnlock(), fixtureMarkerPresent: false, nowUtcMs: Date.now() });
  root.appendChild(el("small", demo.unlocked ? "قفل ساخت کپی (دمو): باز (رکورد مجوز با محدودهٔ کپی ثبت شده)" : `قفل ساخت کپی (دمو): بسته — ${demo.reasonsFa.join("؛ ")}`));
  const real = currentRealCopierLock(Date.now());
  root.appendChild(el("small", `بازار واقعی (معاملات تعهدی): قفل — ${real.reasonsFa.join("؛ ")}`));
  if (cfg.role === "FOLLOWER" && cycles.length) {
    const a = el("a", `دانلود فهرست چرخه‌های کپی (${cycles.length}؛ فقط چرخه‌های DEMO برای قفل بازار واقعی شمرده می‌شوند، حداقل ${MIN_DEMO_CYCLES})`, "dl");
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ schema: DEMO_CYCLES_SCHEMA, exportedAtUtc: new Date().toISOString(), cycles }, null, 1)], { type: "application/json" }));
    a.download = `copier-demo-cycles-${Date.now()}.json`;
    root.appendChild(a);
  }
}
