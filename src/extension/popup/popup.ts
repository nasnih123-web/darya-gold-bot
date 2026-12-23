/**
 * Popup (extension origin): export of REAL logged data as CSV/JSON and an on-demand dry-run
 * walk-forward simulation report. Downloads are plain <a download> links the user clicks
 * personally; nothing is clicked programmatically. Reads the extension's own IndexedDB only.
 */
import { HistoryDb } from "../../storage/history-db";
import { buildBundle, eventsCsv, mazanehCsv, ounceCsv, type ExportEvent } from "../../core/export/export";
import { buildDaryaSeries, buildOunceSeries } from "../../core/market-data/align";
import { walkForward } from "../../core/simulation/sim";
import type { MazanehSample, OunceQuote } from "../../core/market-data/types";
import { tradesBundle, tradesCsv, type TradeRecord } from "../../core/execution/trade-record";
import { estimateLag, DEFAULT_LAG_CONFIG } from "../../core/latency/lag";
import { decomposeDelays } from "../../core/latency/delays";
import { expectancy, type PaperTrade } from "../../core/strategy/paper";
import type { SiteSample } from "../../storage/history-db";
import { toCsv, isoUtc } from "../../core/export/export";
import { renderLiveOunce, renderSources } from "./sources";
import { renderSites } from "./sites";
import { renderCopier } from "./copier-view";
import type { Request, Response } from "../messages";

const $ = (id: string) => document.getElementById(id);

function link(parent: HTMLElement, text: string, content: string, filename: string, mime: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([content], { type: mime }));
  a.download = filename;
  a.textContent = text;
  a.className = "dl";
  parent.appendChild(a);
}

async function prepareExport(): Promise<void> {
  const out = $("export-links");
  const status = $("status");
  if (!out || !status) return;
  out.replaceChildren();
  status.textContent = "در حال خواندن داده‌ها…";
  const db = await HistoryDb.open();
  try {
    const [maz, oun, ev] = await Promise.all([db.all<MazanehSample>("mazaneh"), db.all<OunceQuote>("ounce"), db.all<ExportEvent>("events")]);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const bundle = buildBundle({ mazaneh: maz, ounce: oun, events: ev }, "REAL_LOGGED", Date.now());
    link(out, `JSON کامل (${maz.length + oun.length + ev.length} ردیف)`, JSON.stringify(bundle, null, 1), `darya-log-${stamp}.json`, "application/json");
    link(out, `CSV مظنه (${maz.length})`, mazanehCsv(bundle.mazaneh, "REAL_LOGGED"), `darya-mazaneh-${stamp}.csv`, "text/csv");
    link(out, `CSV اونس (${oun.length})`, ounceCsv(bundle.ounce, "REAL_LOGGED"), `darya-ounce-${stamp}.csv`, "text/csv");
    link(out, `CSV رویدادها (${ev.length})`, eventsCsv(bundle.events, "REAL_LOGGED"), `darya-events-${stamp}.csv`, "text/csv");
    const trades = (await db.all<TradeRecord>("trades")).sort((a, b) => a.createdAtUtcMs - b.createdAtUtcMs);
    link(out, `JSON معاملات دمو (${trades.length})`, JSON.stringify(tradesBundle(trades, Date.now()), null, 1), `darya-trades-${stamp}.json`, "application/json");
    link(out, `CSV معاملات دمو (${trades.length})`, tradesCsv(trades), `darya-trades-${stamp}.csv`, "text/csv");
    // 1.2: lag dataset — per ounce event, the first same-direction mazaneh reaction (REAL logged rows),
    // plus the delay decomposition with intervals (single source: the newest row's source).
    const src = oun.length ? (oun[oun.length - 1] as OunceQuote).sourceId : null;
    const xs = buildOunceSeries(src === null ? oun : oun.filter((q) => q.sourceId === src)).series.slice(-20_000);
    const ds = buildDaryaSeries(maz).series.slice(-20_000);
    const lag = estimateLag(xs, ds, Date.now(), { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 100 });
    const dec = decomposeDelays(xs, ds, lag);
    link(out, `JSON تأخیرها (${dec.pairs.length} رویداد)`, JSON.stringify({ provenance: "REAL_LOGGED", xauSource: src, decomposition: dec.decomposition, lagConfidence: lag.confidence, lagFlags: lag.flags, pairs: dec.pairs }, null, 1), `darya-lag-${stamp}.json`, "application/json");
    link(
      out,
      `CSV رویدادهای تأخیر (${dec.pairs.length})`,
      toCsv(
        ["provenance", "xau_source", "xau_publish_utc", "xau_receive_utc", "xau_dx_usd", "site_observed_utc", "site_delta", "observed_reaction_ms", "actionable_ms"],
        dec.pairs.map((p) => ["REAL_LOGGED", src, isoUtc(p.xauPublishUtcMs), isoUtc(p.xauReceiveUtcMs), p.dx, isoUtc(p.siteObservedUtcMs), p.siteDelta, p.observedReactionMs, p.actionableMs]),
      ),
      `darya-lag-events-${stamp}.csv`,
      "text/csv",
    );
    // 1.2: paper (dry-run) trades — predicted vs realised per trade — and generic-site samples.
    const paper = (await db.all<PaperTrade>("paper")).sort((a, b) => a.openedAtUtcMs - b.openedAtUtcMs);
    const bySite = [...new Set(paper.map((p) => p.siteId))].map((id) => ({ siteId: id, expectancy: expectancy(paper.filter((p) => p.siteId === id)) }));
    link(out, `JSON معاملات کاغذی (${paper.length})`, JSON.stringify({ provenance: "PAPER_LIVE_DATA", note: "dry run on live data; no order was placed", expectancyBySite: bySite, trades: paper }, null, 1), `paper-trades-${stamp}.json`, "application/json");
    link(
      out,
      `CSV معاملات کاغذی (${paper.length})`,
      toCsv(
        ["provenance", "site_id", "direction", "opened_utc", "entry", "predicted_net", "cost", "planned_exit_utc", "status", "closed_utc", "exit", "realised_net", "close_reason", "units"],
        paper.map((p) => [p.provenance, p.siteId, p.direction, isoUtc(p.openedAtUtcMs), p.entryPrice, p.predictedNet, p.cost, isoUtc(p.plannedExitAtUtcMs), p.status, isoUtc(p.closedAtUtcMs), p.exitPrice, p.realisedNet, p.closeReason, p.units]),
      ),
      `paper-trades-${stamp}.csv`,
      "text/csv",
    );
    const ss = await db.all<SiteSample>("siteSamples");
    if (ss.length) link(out, `CSV قیمت سایت‌های دیگر (${ss.length})`, toCsv(["provenance", "site_id", "observed_utc", "price", "selector"], ss.map((r) => ["REAL_LOGGED", r.siteId, isoUtc(r.tsUtcMs), r.price, r.selector])), `site-samples-${stamp}.csv`, "text/csv");
    status.textContent = "پیوندها آماده‌اند؛ برای ذخیره روی هرکدام کلیک کنید.";
  } finally {
    db.close();
  }
}

async function runSimulation(): Promise<void> {
  const out = $("sim");
  if (!out) return;
  out.textContent = "در حال اجرای شبیه‌سازی روی داده‌های ثبت‌شده…";
  const db = await HistoryDb.open();
  try {
    const [maz, oun] = await Promise.all([db.all<MazanehSample>("mazaneh"), db.all<OunceQuote>("ounce")]);
    const xau = buildOunceSeries(oun).series;
    const darya = buildDaryaSeries(maz).series;
    if (xau.length < 50 || darya.length < 50) {
      out.textContent = `دادهٔ کافی نیست (اونس ${xau.length}، مظنه ${darya.length} نقطه). ابتدا چند ساعت پایش کنید.`;
      return;
    }
    const r = walkForward(xau, darya, Date.now());
    const t = r.test;
    out.replaceChildren();
    const pre = document.createElement("pre");
    pre.textContent = [
      "نتیجهٔ شبیه‌سازی (SIMULATION) — معاملهٔ واقعی دمو نیست",
      `تأخیر (آموزش): ${r.lagTrain.lagMs === null ? "نامشخص" : `${(r.lagTrain.lagMs / 1000).toFixed(1)} ث`} — وضعیت ${r.lagTrain.confidence}`,
      `آزمون خارج از نمونه: فرصت ${t.opportunities}، سیگنال ${t.signals}، رد ${t.rejected}، معامله ${t.tradeCount}`,
      `خالص ${Math.round(t.netToman)} تومان، حداکثر افت ${Math.round(t.maxDrawdownToman)}، نرخ موفقیت ${t.winRate === null ? "نامشخص" : (t.winRate * 100).toFixed(0) + "٪"}`,
      `فعال‌سازی: ${r.activation.activate ? "مجاز" : "مجاز نیست"}`,
      ...r.activation.reasonsFa.map((x) => `• ${x}`),
    ].join("\n");
    out.appendChild(pre);
    link(out, "دانلود گزارش کامل شبیه‌سازی (JSON)", JSON.stringify(r, null, 1), `darya-simulation-${Date.now()}.json`, "application/json");
  } finally {
    db.close();
  }
}

$("btn-export")?.addEventListener("click", () => void prepareExport().catch((e: unknown) => { const s = $("status"); if (s) s.textContent = `خطا: ${String(e)}`; }));
$("btn-sim")?.addEventListener("click", () => void runSimulation().catch((e: unknown) => { const s = $("sim"); if (s) s.textContent = `خطا: ${String(e)}`; }));
const srcRoot = $("sources");
if (srcRoot) void renderSources(srcRoot).catch((e: unknown) => { srcRoot.textContent = `خطا: ${String(e)}`; });

// 1.2: live world ounce in the popup (read-only status from the service worker; local IPC, not network polling).
const live = $("live-ounce");
if (live) {
  const tick = async () => {
    try {
      const r = await chrome.runtime.sendMessage<Request, Response>({ type: "GET_FEEDS" });
      renderLiveOunce(live, r && r.ok && "feeds" in r ? r.feeds : null, Date.now());
    } catch {
      renderLiveOunce(live, null, Date.now());
    }
  };
  void tick();
  setInterval(() => void tick(), 1000);
}

const sitesRoot = $("sites");
if (sitesRoot) void renderSites(sitesRoot).catch((e: unknown) => { sitesRoot.textContent = `خطا: ${String(e)}`; });

// 1.3: trade copier between the owner's two accounts (config + status only; nothing here touches a page).
const copierRoot = $("copier");
if (copierRoot) void renderCopier(copierRoot).catch((e: unknown) => { copierRoot.textContent = `خطا: ${String(e)}`; });
