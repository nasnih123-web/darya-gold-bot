/**
 * FIXTURE — synthetic HTML MODELLED on the structure visible in the owner's screenshots of the
 * logged-in demo page (2026-12-23). Labels/texts are taken from the screenshots; the markup,
 * classes and numbers are invented. It is NOT the real DOM (which has not been inspected) and
 * its numbers are NOT market data. Includes the hazards seen on the real page: a «دمو» nav menu
 * item, another extension's «… فقط دمو» panel text, and the PORTFOLIO «بستن» button.
 */
export const FIXTURE_REAL_STRUCTURE_PAGE = `<!doctype html><html lang="fa-IR"><head><title>دموی معاملات مظنه طلا</title></head><body>
<div class="legacy-ext-panel"><span>ربات دموی مظنهٔ طلا</span><span class="tag">فقط دمو</span></div>
<header><nav>
  <a href="/">دریاگلد</a><button class="nav-dd">معاملات تعهدی</button><button class="nav-dd">دمو</button>
  <a href="/rules">قوانین</a><a href="/faq">سوالات متداول</a><a href="/panel">پنل کاربری</a>
</nav></header>
<div class="crumb"><a href="/market/demo">دمو معاملات مظنه</a></div>
<main>
  <section class="book"><h2>سفارش ها</h2>
    <div class="row"><span>۵۲۷۱۴</span><span>۷</span></div>
    <div class="row"><span>۵۲۷۱۱</span><span>۸</span></div>
    <div class="mid"><span>قیمت لحظه‌ای</span><span>۵۲۶۹۶</span></div>
    <div class="row"><span>۵۲۶۹۳</span><span>۵</span></div>
  </section>
  <section class="order-card">
    <div class="card-head"><h2>ثبت سفارش</h2><div class="tabs"><button>سریع</button><button>اوردر</button></div></div>
    <div class="live"><div><span>قیمت لحظه‌ای بازار</span></div><div><b>۵۲۶۹۶</b><small>اسپرد: ۳</small></div></div>
    <div class="vol"><label>حجم</label><div><input placeholder="وارد کنید..."><button>+</button><button>−</button></div></div>
    <div class="tp"><label>حد سود</label><input class="tp-in" placeholder="وارد کنید..."></div>
    <div class="sl"><label>حد ضرر</label><input class="sl-in" placeholder="وارد کنید..."></div>
    <div class="actions"><button class="btn-buy">خرید</button><button class="btn-sell">فروش</button></div>
  </section>
  <section class="portfolio-card">
    <div class="card-head"><h2>پرتفوی شما</h2></div>
    <div class="box"><span>موجودی کل</span><b>۹۹۵,۰۰۰,۰۰۰ تومان</b></div>
    <div class="box"><span>ارزش پرتفو</span><b>۳,۹۳۲,۰۰۰ تومان</b></div>
    <div class="box"><span>پرتفوی مسدود</span><small>پس از بستن معامله آزاد می‌شود</small><b>۰ تومان</b></div>
    <div class="box"><span>نوع پرتفو</span><button>یک واحدی</button><button>نیم واحدی</button></div>
    <div class="box"><span>وجه تضمین</span><b>۲,۳۰۰,۰۰۰ تومان</b></div>
    <div class="box"><span>مقدار هر خط</span><b>۲۳,۰۰۰ تومان</b></div>
    <div class="pf-actions"><button class="pf-inc">افزایش پرتفو</button><button class="pf-dec">کاهش پرتفو</button><button class="pf-close">بستن</button></div>
  </section>
  <section class="my-orders"><h2>سفارش‌های من</h2>
    <div class="tabs"><button>اوردرها</button><button>معاملات باز</button><button>تاریخچه</button></div>
    <table><thead><tr><th>نوع</th><th>مقدار</th><th>قیمت</th><th>زمان</th><th>سود/زیان</th><th>قیمت حراج</th><th>حد سود</th><th>حد ضرر</th><th>ویرایش</th><th>بستن معامله</th></tr></thead>
    <tbody><tr class="open-trade"><td>خرید</td><td>۱</td><td>۵۲۶۹۹</td><td>۰۴:۱۰</td><td>-</td><td>-</td><td>-</td><td>-</td><td><button class="row-edit">ویرایش</button></td><td><button class="row-close">بستن معامله</button></td></tr></tbody></table>
  </section>
</main></body></html>`;
