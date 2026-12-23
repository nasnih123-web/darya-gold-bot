/**
 * FIXTURE — static page MODELLED on the owner's screenshots, with ONE open trade in the
 * «معاملات باز» tab. The open-trades row and its close button have NOT been seen on the real
 * page; this shape is an assumption used only to test the extension's rules. Numbers are invented.
 * 1.2.1: the «معاملات باز» HEADER row is the one observed on the real page 2026-12-24 (read-only);
 * the data row and its «بستن» button text remain assumptions (no open row has been seen).
 */
export const FIXTURE_OPEN_TRADES_PAGE = `<!doctype html><html lang="fa-IR"><head><title>دموی معاملات مظنه طلا</title></head><body>
<div class="legacy-ext-panel"><span>ربات دموی مظنهٔ طلا</span><span class="tag">فقط دمو</span></div>
<header><nav><button class="nav-dd">دمو</button></nav></header>
<div class="crumb"><a href="/market/demo">دمو معاملات مظنه</a></div>
<main>
  <section class="order-card">
    <div class="card-head"><h2>ثبت سفارش</h2><div class="tabs"><button class="t-quick active">سریع</button><button class="t-order">اوردر</button></div></div>
    <div class="live"><div><span>قیمت لحظه‌ای بازار</span></div><div><b id="price">۵۲٬۶۹۶</b><small>اسپرد: ۳</small></div></div>
    <div class="vol"><label>حجم</label><div><input id="vol" value="۱"><button>+</button><button>−</button></div></div>
    <div class="tp"><label>حد سود</label><input class="tp-in"></div>
    <div class="sl"><label>حد ضرر</label><input class="sl-in"></div>
    <div class="actions"><button class="btn-buy">خرید</button><button class="btn-sell">فروش</button></div>
  </section>
  <section class="portfolio-card">
    <div class="card-head"><h2>پرتفوی شما</h2></div>
    <div class="box"><span>ارزش پرتفو</span><b>۱۰٬۰۰۰٬۰۰۰ تومان</b></div>
    <div class="box"><span>پرتفوی مسدود</span><b>۲٬۳۰۰٬۰۰۰ تومان</b></div>
    <div class="box pf-type"><span>نوع پرتفو</span><div><button class="pt-unit active">یک واحدی</button><button class="pt-half">نیم واحدی</button></div></div>
    <div class="pf-actions"><button class="pf-inc">افزایش پرتفو</button><button class="pf-dec">کاهش پرتفو</button><button class="pf-close">بستن</button></div>
    <table class="pf-table"><tbody><tr><td>پرتفو</td><td><button class="pf-row-close">بستن</button></td></tr></tbody></table>
  </section>
  <section class="my-orders"><h2>سفارش‌های من</h2>
    <div class="tabs"><button class="tab t-orders" aria-selected="false">اوردرها</button><button class="tab t-open" aria-selected="true">معاملات باز</button><button class="tab t-hist" aria-selected="false">تاریخچه</button></div>
    <div class="pane orders" hidden><table><thead><tr><th>نوع</th><th>مقدار</th><th>قیمت</th><th>لغو سفارش</th></tr></thead>
      <tbody><tr><td>خرید</td><td>۱</td><td>۵۲۶۰۰</td><td><button class="cancel-order">لغو سفارش</button></td></tr></tbody></table></div>
    <div class="pane open"><table><thead><tr><th>نوع</th><th>مقدار</th><th>قیمت</th><th>زمان</th><th>سود/زیان</th><th>قیمت حراج</th><th>حد سود</th><th>حد ضرر</th><th>ویرایش</th><th>بستن معامله</th></tr></thead>
      <tbody><tr class="open-trade"><td>خرید</td><td>۱</td><td>۵۲٬۶۹۹</td><td>۰۴:۱۰</td><td>-۶۹٬۰۰۰</td><td>۵۱٬۰۰۰</td><td>-</td><td>-</td><td><button class="row-edit">ویرایش</button></td><td><button class="row-close">بستن</button></td></tr></tbody></table></div>
  </section>
</main></body></html>`;
