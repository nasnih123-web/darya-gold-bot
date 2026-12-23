/**
 * DaryaGold demo-mazaneh adapter (1.2): the existing DaryaGold-specific modules behind the SiteAdapter
 * interface — URL guard (url-guard.ts), demo verification (demo-verify.ts), read fields (page-reader.ts),
 * controls (controls.ts), open-trade row close (open-trades.ts, used only by the DomPageActuator),
 * denylist (hints.ts). The 10-condition gate, the build-level permission lock, row-close-only and
 * blocked-amount confirmation stay exactly where they were.
 *
 * 1.2.1 — applied from the read-only observation of the real page (2026-12-24, by Hark's browser; this
 * extension was NOT run there; docs/reports/REAL_PAGE_OBSERVATION_2026-12-24.md):
 *  - verifyDemo: exact URL + document title «دموی معاملات مظنه طلا» + site breadcrumb link
 *    «دمو معاملات مظنه» → /market/demo; «دسترسی محدود» lock page ⇒ not verified + reload hint.
 *  - observed-page.ts: label-anchored readers, «نوع پرتفو» (only «یک واحدی» may enter), «ثبت سفارش» tab
 *    (only «سریع»), OBSERVED_ORDER_BOOK (display/log only; cost model unchanged).
 *  - open-trades.ts: close only in the «بستن معامله» column of the matching row; empty state recognised.
 */
import { checkUrl, ALLOWED_ORIGIN, ALLOWED_PATH } from "../extension/content/url-guard";
import { verifyDemo } from "../extension/content/demo-verify";
import { READ_FIELDS, READ_FIELD_FA } from "../extension/content/page-reader";
import { CONTROL_FIELDS } from "../extension/content/controls";
import { denyReason } from "../extension/content/hints";
import { DEMO_BREADCRUMB_HREF, DEMO_DOC_TITLE } from "../extension/content/demo-verify";
import type { SiteAdapter } from "./site-adapter";

export const DARYAGOLD_ADAPTER: SiteAdapter = Object.freeze({
  id: "daryagold-demo-mazaneh",
  kind: "BUILTIN" as const,
  displayNameFa: "دریاگلد — دموی مظنه",
  origin: ALLOWED_ORIGIN,
  matchesUrl: (href: string) => checkUrl(href).ok,
  readFields: READ_FIELDS.map((id) => ({ id, labelFa: READ_FIELD_FA[id], ...(id === "mazanehPrice" ? { isPrice: true } : {}) })),
  controlFields: [...CONTROL_FIELDS, "openTradeRowClose"],
  clickCapability: "GATED_DEMO" as const,
  demoUrlAllowlist: [`${ALLOWED_ORIGIN}${ALLOWED_PATH}`],
  verifyDemo,
  denyReason,
  priceUnitFa: "مظنه (تومان/مثقال)",
});

/** Structural anchors observed on the real page 2026-12-24 (labels only — no account data). */
export const DARYAGOLD_OBSERVED_ANCHORS = Object.freeze({
  observedAt: "2026-12-24T01:20+03:30",
  documentTitle: DEMO_DOC_TITLE,
  breadcrumbHref: DEMO_BREADCRUMB_HREF,
  accessLockText: "دسترسی محدود",
  orderCard: Object.freeze({ title: "ثبت سفارش", tabs: Object.freeze(["سریع", "اوردر"]), allowedTab: "سریع", volume: "حجم", stopLoss: "حد ضرر", takeProfit: "حد سود", buy: "خرید", sell: "فروش" }),
  portfolioCard: Object.freeze({ title: "پرتفوی شما", fields: Object.freeze(["موجودی کل", "ارزش پرتفو", "پرتفوی مسدود", "وجه تضمین", "مقدار هر خط"]), typeLabel: "نوع پرتفو", types: Object.freeze(["یک واحدی", "نیم واحدی"]), allowedType: "یک واحدی" }),
  orderBook: Object.freeze({ title: "سفارش ها", divider: "قیمت لحظه‌ای", label: "OBSERVED_ORDER_BOOK" }),
  // Same list as open-trades.ts OPEN_TRADES_HEADERS_OBSERVED (not imported: adapters never import the close-row module; equality is tested).
  openTrades: Object.freeze({ tab: "معاملات باز", headers: Object.freeze(["نوع", "مقدار", "قیمت", "زمان", "سود/زیان", "قیمت حراج", "حد سود", "حد ضرر", "ویرایش", "بستن معامله"] as const), closeColumn: "بستن معامله", empty: "شما هیچ معامله بازی ندارید" }),
  denylist: Object.freeze(["بستن (پرتفوی شما)", "افزایش پرتفو", "کاهش پرتفو", "لغو سفارش", "بستن اخبار لحظه‌ای", "یک واحدی", "نیم واحدی", "اوردر"]),
});
