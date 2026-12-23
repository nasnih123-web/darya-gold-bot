/**
 * FIXTURE — synthetic HTML imitating a possible DaryaGold demo page layout.
 * It is NOT a copy of the real site; the real DOM has not been inspected yet.
 * Used only in unit tests; never shipped to the operational panel.
 */
export const FIXTURE_DEMO_PAGE = `<!doctype html><html lang="fa"><head><title>دموی معاملات مظنه طلا</title><!-- FIXTURE --></head><body>
<div class="crumb"><a href="/market/demo">دمو معاملات مظنه</a></div>
<header><nav><h1 class="acct-kind">دمو معاملات مظنه</h1><span class="menu">دمو</span><a href="/market/mazaneh">بازار</a></nav></header>
<main>
  <div class="quote"><span id="mazaneh-price">۵۲٬۷۳۷</span></div>
  <section class="account">
    <div>موجودی کل: <b data-testid="total">۹۹۹٬۰۰۰٬۰۰۰</b></div>
    <div>ارزش پرتفو: <b data-testid="portfolio">۱٬۰۰۰٬۰۰۰</b></div>
    <div>مبلغ مسدود: <b data-testid="blocked">۰</b></div>
    <div>وجه تضمین: <b data-testid="margin">۲٬۳۰۰٬۰۰۰</b></div>
  </section>
  <div class="trade"><button class="buy">خرید</button><button class="sell">فروش</button><input name="volume" value="1"></div>
</main></body></html>`;

/** FIXTURE — page with NO demo sign in the site DOM. */
export const FIXTURE_NO_DEMO_PAGE = `<!doctype html><html lang="fa"><body>
<main><span id="mazaneh-price">۵۲٬۷۳۷</span>
<p>در این مقاله دربارهٔ تفاوت حساب واقعی و حساب دمو و نحوهٔ استفاده از آن توضیح می‌دهیم و نکات زیادی می‌گوییم.</p></main>
</body></html>`;

export const FIXTURE_CALIBRATION = {
  mazanehPrice: "#mazaneh-price",
  totalBalance: 'b[data-testid="total"]',
  portfolioValue: 'b[data-testid="portfolio"]',
  blockedAmount: 'b[data-testid="blocked"]',
  margin: 'b[data-testid="margin"]',
} as const;
