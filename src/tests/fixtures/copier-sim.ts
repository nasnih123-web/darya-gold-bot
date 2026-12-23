/**
 * FIXTURE — a simulated DaryaGold demo-mazaneh page in jsdom for the trade-copier integration test.
 * Labels follow the read-only observation of 2026-12-24 (order card, portfolio card, «معاملات باز» headers and
 * empty state); the open-trade ROW shape, its «بستن» button and the server behaviour (a row appears and the
 * blocked amount rises `serverMs` after «خرید»/«فروش») are ASSUMPTIONS / SIMULATION, not the real site.
 */
import { JSDOM } from "jsdom";

export const MARGIN = 2_300_000;

const HTML = `<!doctype html><html lang="fa-IR"><head><title>دموی معاملات مظنه طلا</title></head><body>
<div class="crumb"><a href="/market/demo">دمو معاملات مظنه</a></div>
<main>
  <section class="order-card">
    <div class="card-head"><h2>ثبت سفارش</h2><div class="tabs"><button class="t-quick active">سریع</button><button class="t-order">اوردر</button></div></div>
    <div class="live"><div><span>قیمت لحظه‌ای بازار</span></div><div><b id="price">۵۲٬۶۹۶</b><small>اسپرد: ۳</small></div></div>
    <div class="vol"><label>حجم</label><div><input id="vol" value="۱"><button class="vp">+</button><button class="vm">−</button></div></div>
    <div class="tp"><label>حد سود</label><input class="tp-in"></div>
    <div class="sl"><label>حد ضرر</label><input class="sl-in"></div>
    <div class="actions"><button class="btn-buy">خرید</button><button class="btn-sell">فروش</button></div>
  </section>
  <section class="portfolio-card">
    <div class="card-head"><h2>پرتفوی شما</h2></div>
    <div class="box"><span>ارزش پرتفو</span><b>۱۰۰٬۰۰۰٬۰۰۰ تومان</b></div>
    <div class="box"><span>پرتفوی مسدود</span><b id="blocked">۰ تومان</b></div>
    <div class="box pf-type"><span>نوع پرتفو</span><div><button class="pt-unit active">یک واحدی</button><button class="pt-half">نیم واحدی</button></div></div>
    <div class="pf-actions"><button class="pf-inc">افزایش پرتفو</button><button class="pf-dec">کاهش پرتفو</button><button class="pf-close">بستن</button></div>
  </section>
  <section class="my-orders"><h2>سفارش‌های من</h2>
    <div class="tabs"><button class="tab t-orders" aria-selected="false">اوردرها</button><button class="tab t-open" aria-selected="true">معاملات باز</button><button class="tab t-hist" aria-selected="false">تاریخچه</button></div>
    <div class="pane open"><table><thead><tr><th>نوع</th><th>مقدار</th><th>قیمت</th><th>زمان</th><th>سود/زیان</th><th>قیمت حراج</th><th>حد سود</th><th>حد ضرر</th><th>ویرایش</th><th>بستن معامله</th></tr></thead>
      <tbody id="rows"></tbody></table></div>
  </section>
</main></body></html>`;

export interface SimTrade {
  id: number;
  side: "BUY" | "SELL";
  vol: number;
  entry: number;
  time: string;
  tp: string;
  sl: string;
}

export interface SimPage {
  dom: JSDOM;
  doc: Document;
  win: Window;
  trades: SimTrade[];
  blocked: () => number;
  clicks: Record<string, number>;
  /** Owner's manual action on THIS page (test only). */
  manualOpen: (side: "BUY" | "SELL", vol: number, tp?: number, sl?: number) => void;
  manualClose: (id: number) => void;
  /** The site's own TP/SL closing a trade (no click). */
  siteClose: (id: number) => void;
  setPrice: (p: number) => void;
}

const fa = (n: number) => Math.round(n).toLocaleString("fa-IR").replace(/,/g, "٬");

export function simPage(opts: { serverMs?: number; clampVolumeTo?: number } = {}): SimPage {
  const dom = new JSDOM(HTML, { url: "https://daryagold.com/market/demo/mazaneh" });
  const doc = dom.window.document;
  const win = dom.window as unknown as Window;
  const serverMs = opts.serverMs ?? 30;
  const trades: SimTrade[] = [];
  let blocked = 0;
  let seq = 0;
  let price = 52_696;
  const clicks: Record<string, number> = {};
  const q = <T extends Element>(s: string) => doc.querySelector(s) as T;
  const toEn = (s: string) => s.replace(/[۰-۹]/g, (c) => String(c.charCodeAt(0) - 0x06f0)).replace(/[٬,\s]/g, "");
  const render = () => {
    q("#blocked").textContent = `${fa(blocked)} تومان`;
    const tb = q("#rows");
    tb.replaceChildren();
    for (const t of trades) {
      const tr = doc.createElement("tr");
      for (const v of [t.side === "BUY" ? "خرید" : "فروش", fa(t.vol), fa(t.entry), t.time, "۰", "-", t.tp ? fa(Number(t.tp)) : "-", t.sl ? fa(Number(t.sl)) : "-"]) {
        const td = doc.createElement("td");
        td.textContent = v;
        tr.appendChild(td);
      }
      const te = doc.createElement("td");
      const eb = doc.createElement("button");
      eb.className = "row-edit";
      eb.textContent = "ویرایش";
      te.appendChild(eb);
      const tc = doc.createElement("td");
      const cb = doc.createElement("button");
      cb.className = "row-close";
      cb.textContent = "بستن";
      cb.addEventListener("click", () => {
        clicks[".row-close"] = (clicks[".row-close"] ?? 0) + 1;
        close(t.id);
      });
      tc.appendChild(cb);
      tr.append(te, tc);
      tb.appendChild(tr);
    }
    if (!trades.length) {
      const tr = doc.createElement("tr");
      const td = doc.createElement("td");
      td.colSpan = 10;
      td.textContent = "شما هیچ معامله بازی ندارید";
      tr.appendChild(td);
      tb.appendChild(tr);
    }
  };
  const open = (side: "BUY" | "SELL") => {
    clicks[side] = (clicks[side] ?? 0) + 1;
    const vol = Number(toEn((q<HTMLInputElement>("#vol")).value));
    const tp = toEn(q<HTMLInputElement>(".tp-in").value);
    const sl = toEn(q<HTMLInputElement>(".sl-in").value);
    if (!(vol > 0)) return;
    setTimeout(() => {
      seq += 1;
      trades.push({ id: seq, side, vol, entry: side === "BUY" ? price + 3 : price, time: `۰۴:${String(seq).padStart(2, "0")}`, tp, sl });
      blocked += vol * MARGIN;
      render();
    }, serverMs);
  };
  const close = (id: number) => {
    setTimeout(() => {
      const i = trades.findIndex((t) => t.id === id);
      if (i < 0) return;
      blocked -= (trades[i] as SimTrade).vol * MARGIN;
      trades.splice(i, 1);
      render();
    }, serverMs);
  };
  q(".btn-buy").addEventListener("click", () => open("BUY"));
  q(".btn-sell").addEventListener("click", () => open("SELL"));
  for (const s of [".pf-close", ".pf-inc", ".pf-dec"]) q(s).addEventListener("click", () => (clicks[s] = (clicks[s] ?? 0) + 1));
  if (opts.clampVolumeTo !== undefined) {
    const vol = q<HTMLInputElement>("#vol");
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(vol) as object, "value")!.set!;
    vol.addEventListener("input", () => setter.call(vol, String(opts.clampVolumeTo)));
  }
  render();
  const setInput = (sel: string, v: string) => {
    const el = q<HTMLInputElement>(sel);
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) as object, "value")!.set!;
    setter.call(el, v);
  };
  return {
    dom,
    doc,
    win,
    trades,
    blocked: () => blocked,
    clicks,
    manualOpen: (side, vol, tp, sl) => {
      setInput("#vol", String(vol));
      setInput(".tp-in", tp === undefined ? "" : String(tp));
      setInput(".sl-in", sl === undefined ? "" : String(sl));
      open(side);
    },
    manualClose: (id) => close(id),
    siteClose: (id) => close(id),
    setPrice: (p) => {
      price = p;
    },
  };
}
