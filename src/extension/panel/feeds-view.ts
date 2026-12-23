/**
 * Persian text for the panel's real-time XAU source (spec §13 part 1) and FX (part 4) sections. Pure
 * (testable). Never claims "live" unless the service worker's feed gate says so; a source without
 * measured quality is shown as unverified; a missing timestamp is shown as missing.
 */
import type { FeedsPublicStatus } from "../background/feeds";
import type { ConnectionState } from "../../core/market-data/providers/provider-interface";

export const FEED_STATE_FA: Readonly<Record<ConnectionState | "OFF", string>> = {
  NOT_CONFIGURED: "پیکربندی نشده (کلید API در popup وارد نشده)",
  CONNECTING: "در حال اتصال",
  AUTHENTICATING: "در حال احراز هویت",
  LIVE: "متصل",
  MARKET_CLOSED: "بازار بسته",
  RECONNECTING: "در حال اتصال مجدد",
  DISCONNECTED: "قطع",
  STOPPED_TERMINAL: "متوقف (خطای کلید/اشتراک/سهمیه — اتصال خودکار انجام نمی‌شود)",
  OFF: "خاموش",
};

const t = (ms: number | null | undefined) => (ms === null || ms === undefined ? "نامشخص" : new Date(ms).toLocaleTimeString("fa-IR"));
const n = (x: number | null | undefined, d = 0) => (x === null || x === undefined || !Number.isFinite(x) ? "نامشخص" : x.toLocaleString("fa-IR", { maximumFractionDigits: d }));

export interface FeedSection {
  readonly title: string;
  readonly ok: boolean;
  readonly lines: readonly string[];
  /** Visible links (e.g. a source's required attribution). */
  readonly links?: readonly { readonly text: string; readonly url: string }[];
}

export function feedLines(f: FeedsPublicStatus | null): FeedSection[] {
  if (!f) return [{ title: "داده‌های اونس — منبع لحظه‌ای", ok: false, lines: ["وضعیت منابع لحظه‌ای از سرویس‌ورکر دریافت نشد"] }, { title: "نرخ ارز (USD/IRR)", ok: false, lines: ["نامشخص — مدل بدون ارز، بدون سیگنال خودکار"] }];
  const x = f.xau;
  const e = x.latest;
  const xl: string[] = [];
  xl.push(x.liveLabel ? "وضعیت: زنده (کیفیت اندازه‌گیری‌شده معتبر)" : `وضعیت: غیرزنده — ${x.blocksFa.join("، ") || "نامشخص"}`);
  for (const p of x.providers) {
    const h = p.health;
    xl.push(
      `${p.displayName}: ${FEED_STATE_FA[p.state]} · کیفیت ${p.quality === "OK" ? "معتبر" : p.quality === "UNVERIFIED" ? "اندازه‌گیری‌نشده" : p.quality === "DEGRADED" ? "کمتر از حداقل" : p.quality === "STALE" ? "کهنه" : "قطع"}` +
        (h && h.publishIntervalMs ? ` · میانهٔ فاصلهٔ انتشار قیمت متفاوت ${n(h.publishIntervalMs.median / 1000, 1)} ث` : "") +
        (h && h.receiveMinusPublishMs ? ` · تأخیر دریافت p95 ${n(h.receiveMinusPublishMs.p95)} ms` : "") +
        (p.lastError ? ` · خطا: ${p.lastError}` : ""),
    );
  }
  if (e) {
    xl.push(`${x.liveLabel ? "قیمت" : "آخرین قیمت (لحظه‌ای نیست)"}: ${n(e.price, 2)} · زمان انتشار ${t(e.publishedAtUtcMs)} · زمان دریافت ${t(e.receivedAtUtcMs)} · عمر ${x.ageMs === null ? "نامشخص" : `${n(x.ageMs / 1000, 1)} ث`}${e.sourceTimestampUtcMs === null ? " · زمان منبع بالادستی ارائه نشده" : ""}`);
  }
  if (x.comparison) xl.push(x.comparison.comparable ? `اختلاف با منبع دوم: ${n(x.comparison.divergenceBps, 1)} واحد پایه${x.comparison.divergent ? " (بیش از حد مجاز)" : ""}` : `مقایسه با منبع دوم ممکن نیست (${x.comparison.reason})`);
  else xl.push("منبع ثانویه: فعال نیست یا داده ندارد — صحت‌سنجی متقابل انجام نمی‌شود");
  const fx = f.fx;
  const fl: string[] = [`نوع نرخ مدل: ${fx.modelRateTypeFa}`];
  const L = fx.latest;
  if (L) fl.push(`USD/IRR ${L.symbol === "USDT/IRR" ? "(تتر — نرخ دلار نیست)" : ""}: ${n(L.valueToman)} تومان · ${L.market} · سمت ${L.side} · انتشار ${t(L.publishedAtUtcMs)} · عمر ${L.ageMs === null ? "نامشخص" : `${n(L.ageMs / 1000)} ث`} · اعتبار: ${L.validationFa}`);
  else fl.push("هیچ نرخ ارزی دریافت نشده است");
  for (const s of fx.sources) fl.push(`${s.sourceId}: ${FEED_STATE_FA[s.state as ConnectionState | "OFF"] ?? s.state} (${s.rateTypeFa})`);
  fl.push(fx.noteFa);
  const out: FeedSection[] = [
    { title: "داده‌های اونس — منبع لحظه‌ای (WebSocket)", ok: x.liveLabel, lines: xl },
    { title: "نرخ ارز (USD/IRR)", ok: !!L && L.validation === "VALID", lines: fl },
  ];
  const r = f.reference;
  if (r && r.state !== "OFF") {
    out.push({
      title: "مرجع طلاسنج (فقط نمایش؛ منبع تحلیل نیست)",
      ok: false,
      lines: [
        `وضعیت: ${FEED_STATE_FA[r.state as ConnectionState | "OFF"] ?? r.state}${r.lastError ? ` · خطا: ${r.lastError}` : ""}`,
        `اونس: ${n(r.ounceUsd, 2)} دلار (بدون زمان انتشار) · مظنهٔ تهران: ${n(r.mazanehToman)} تومان · «دلار تهران»: ${n(r.usdToman)} تومان (نوع نرخ مشخص نشده)`,
        `زمان دریافت ${t(r.receivedAtUtcMs)}${r.ounceChangeMedianMs !== null ? ` · میانهٔ فاصلهٔ تغییر اونس اندازه‌گیری‌شده ${n(r.ounceChangeMedianMs / 1000, 1)} ث` : ""}`,
        r.noteFa,
      ],
      links: [{ text: r.attribution.textFa, url: r.attribution.url }],
    });
  }
  return out;
}
