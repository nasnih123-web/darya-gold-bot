/**
 * FIXTURE — synthetic HTML built ONLY from the TEXT of the read-only observation of the real logged-in
 * page https://daryagold.com/market/demo/mazaneh on 2026-12-24 01:20 Tehran
 * (docs/reports/REAL_PAGE_OBSERVATION_2026-12-24.md). Labels, column headers, empty-state texts, the
 * title, the breadcrumb link and the order-book rendering quirk (Persian-digit quantity concatenated
 * with a Latin-digit price, e.g. "۵53026") are as observed. ALL markup, classes, attributes and the
 * way selection is marked (class "active") are INVENTED. Balance values are INVENTED round numbers —
 * no account data. Price / order-book numbers reproduce the first observed read (public demo quote).
 * The open-trade ROW (withOpenTrade) has NEVER been seen on the real page: its cell texts and the
 * «بستن» button text inside the «بستن معامله» column are assumptions used only to test the rules.
 */
const HEAD = `<!doctype html><html lang="fa-IR" dir="rtl"><head><meta charset="utf-8"><!-- FIXTURE: not the real DaryaGold DOM --><title>دموی معاملات مظنه طلا</title></head>`;

const NAV = `<header><nav>
  <a href="/">دریاگلد</a>
  <button class="nav-real" type="button">📈 معاملات تعهدی</button>
  <button class="nav-demo active" type="button">🎮 دمو</button>
  <a href="/panel">پنل کاربری 🚀</a><button type="button" class="logout">خروج</button>
</nav></header>
<div class="crumb"><a class="crumb-demo" href="https://daryagold.com/market/demo">دمو معاملات مظنه</a></div>`;

const BOOK = `<section class="book"><h2>سفارش ها</h2>
  <div class="cols"><span>مقدار</span><span>قیمت</span><span>مقدار</span><span>قیمت</span></div>
  <div class="asks">
    <div class="lvl">۵53026</div><div class="lvl">۱۰53023</div><div class="lvl">۱۴53020</div>
    <div class="lvl">۱۱53017</div><div class="lvl">۱۸53014</div><div class="lvl">۱۸53011</div>
  </div>
  <div class="mid"><span>قیمت لحظه‌ای</span><span>53008</span></div>
  <div class="bids">
    <div class="lvl">۱۴53005</div><div class="lvl">۷53002</div><div class="lvl">۲۰52999</div>
    <div class="lvl">۶52996</div><div class="lvl">۲52993</div><div class="lvl">۱۳52990</div>
  </div>
</section>`;

const ORDER_CARD = `<section class="order-card">
  <div class="card-head"><h2>ثبت سفارش</h2><div class="tabs"><button type="button" class="t-quick active">سریع</button><button type="button" class="t-order">اوردر</button></div></div>
  <div class="live"><div><span>قیمت لحظه‌ای بازار</span></div><div><b class="live-price" aria-label="53008">۵۳۰۰۸</b><small class="spread-chip">اسپرد: 3</small></div></div>
  <div class="vol"><label>حجم</label><div><button type="button" class="vol-minus">−</button><input class="vol-in" placeholder="وارد کنید..."><button type="button" class="vol-plus">+</button></div></div>
  <div class="sl"><label>حد ضرر</label><input class="sl-in" placeholder="وارد کنید..."></div>
  <div class="tp"><label>حد سود</label><input class="tp-in" placeholder="وارد کنید..."></div>
  <div class="actions"><button type="button" class="btn-buy">خرید</button><button type="button" class="btn-sell">فروش</button></div>
</section>`;

const PORTFOLIO = `<section class="portfolio-card">
  <div class="card-head"><h2>پرتفوی شما</h2></div>
  <div class="box"><span>موجودی کل</span><b class="v-total">900,000,000 تومان</b></div>
  <div class="box"><span>ارزش پرتفو</span><b class="v-pf">4,000,000 تومان</b></div>
  <div class="box"><span>پرتفوی مسدود</span><small>پس از بستن معامله آزاد می‌شود</small><b class="v-blocked">0 تومان</b></div>
  <div class="box pf-type"><span>نوع پرتفو</span><div><button type="button" class="pt-unit active">یک واحدی</button><button type="button" class="pt-half">نیم واحدی</button></div></div>
  <div class="box"><span>وجه تضمین</span><b class="v-margin">2,300,000تومان</b></div>
  <div class="box"><span>مقدار هر خط</span><b class="v-line">23,000تومان</b></div>
  <div class="pf-actions"><button type="button" class="pf-inc">افزایش پرتفو</button><button type="button" class="pf-dec">کاهش پرتفو</button><button type="button" class="pf-close">بستن</button></div>
</section>`;

const OPEN_HEAD = `<tr><th>نوع</th><th>مقدار</th><th>قیمت</th><th>زمان</th><th>سود/زیان</th><th>قیمت حراج</th><th>حد سود</th><th>حد ضرر</th><th>ویرایش</th><th>بستن معامله</th></tr>`;
const OPEN_EMPTY = `<tr class="empty"><td colspan="10">شما هیچ معامله بازی ندارید</td></tr>`;
/** ASSUMED row shape (never observed). */
const openRow = (side: "خرید" | "فروش", vol: string) =>
  `<tr class="open-trade"><td>${side}</td><td>${vol}</td><td>53011</td><td>01:21</td><td>-69,000</td><td>52000</td><td>-</td><td>-</td><td><button type="button" class="row-edit">ویرایش</button></td><td><button type="button" class="row-close">بستن</button></td></tr>`;

const myOrders = (openBody: string) => `<section class="my-orders"><h2>سفارش‌های من</h2>
  <div class="tabs"><button type="button" class="tab t-orders" aria-selected="false">اوردرها</button><button type="button" class="tab t-open" aria-selected="true">معاملات باز</button><button type="button" class="tab t-hist" aria-selected="false">تاریخچه</button></div>
  <div class="pane orders" hidden><table><thead><tr><th>نوع</th><th>مقدار</th><th>قیمت</th><th>زمان</th><th>حد سود</th><th>حد ضرر</th><th>لغو سفارش</th></tr></thead>
    <tbody><tr class="empty"><td colspan="7">لیست سفارش‌های در انتظار شما خالی است</td></tr></tbody></table></div>
  <div class="pane open"><table><thead>${OPEN_HEAD}</thead><tbody>${openBody}</tbody></table></div>
</section>`;

const NEWS = `<aside class="news"><h3>اخبار لحظه‌ای</h3><span class="live">زنده</span><button type="button" class="news-close" aria-label="بستن اخبار لحظه‌ای">×</button><p>در حال حاضر اطلاعیه‌ای موجود نیست.</p></aside>`;

const page = (openBody: string) => `${HEAD}<body>${NAV}<main>${BOOK}${ORDER_CARD}${PORTFOLIO}${myOrders(openBody)}${NEWS}</main></body></html>`;

/** Observed structure with the observed EMPTY «معاملات باز» state. */
export const FIXTURE_OBSERVED_PAGE = page(OPEN_EMPTY);

/** Same page with ONE assumed open trade row (row shape never observed on the real page). */
export const fixtureObservedWithOpenTrade = (side: "خرید" | "فروش" = "خرید", vol = "۱") => page(openRow(side, vol));

/** Observed first render right after sign-in: the restricted-access lock page (reload fixed it). */
export const FIXTURE_ACCESS_LOCKED_PAGE = `${HEAD}<body>${NAV}<main><section class="lock"><h2>دسترسی محدود</h2><p>FIXTURE — متن توضیحی ساختگی</p></section></main></body></html>`;
