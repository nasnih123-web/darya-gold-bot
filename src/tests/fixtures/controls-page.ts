/**
 * FIXTURE — synthetic page with trade controls and an open-positions table, including a
 * PORTFOLIO close control that must never be accepted. NOT a copy of the real site.
 */
export const FIXTURE_CONTROLS_PAGE = `<!doctype html><html lang="fa"><body>
<span class="acct-kind">حساب دمو</span><span id="mazaneh-price">۵۲٬۷۳۷</span>
<div class="trade"><button class="buy">خرید</button><button class="sell">فروش</button><input name="volume" value="۲"></div>
<div class="portfolio-bar"><button class="close-portfolio">بستن پرتفو</button></div>
<table class="positions"><tbody>
  <tr class="pos"><td>خرید</td><td>۱</td><td><button class="close-trade">بستن معامله</button></td></tr>
</tbody></table>
</body></html>`;
