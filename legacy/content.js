// پنل فارسی سریع روی صفحهٔ دریا گلد — فقط دمو، معاملهٔ واقعی قفل است.
(function () {
  "use strict";
  if (document.getElementById("darya-bot-panel")) return;
  const fa = (n, d) => (n == null || isNaN(n) ? "—" : Number(n).toLocaleString("fa-IR", { maximumFractionDigits: d == null ? 0 : d }));
  const DEFAULTS = {
    volumeMode: "manual", manualVolume: 1, riskPercent: 1, balanceToman: 0,
    takeProfitToman: 70000, stopLossToman: 30000, ounceMoveUsd: 1,
    lookbackSeconds: 60, valuePerLineToman: 22000, maxHoldSeconds: 600,
    cooldownSeconds: 60, maxTradesPerDay: 20, dailyLossLimitToman: 0,
    dryRun: true, demoMarker: "دمو",
    selectors: { price: "", buy: "", sell: "", close: "", volume: "" },
    presets: [
      { name: "محافظه‌کار", volume: 0.5, tp: 50000, sl: 20000, move: 1.5 },
      { name: "متعادل", volume: 1, tp: 70000, sl: 30000, move: 1 },
      { name: "سریع", volume: 2, tp: 100000, sl: 40000, move: 0.5 }
    ]
  };
  let cfg = JSON.parse(JSON.stringify(DEFAULTS));
  let strat = null, running = false, timer = null, ounce = null, ounceAt = 0, darya = null, pickFor = null;

  const panel = document.createElement("div");
  panel.id = "darya-bot-panel"; panel.dir = "rtl"; panel.lang = "fa";
  panel.innerHTML = `
    <div class="db-head"><b>ربات دموی طلای آب‌شده</b><span class="db-badge">فقط دمو</span>
      <button id="db-min" title="جمع‌کردن">—</button></div>
    <div class="db-body">
      <div class="db-warn">منبع رایگان اونس حدود هر ۳۰ ثانیه به‌روز می‌شود، نه لحظه‌به‌لحظه؛ سود تضمین نمی‌شود. معاملهٔ واقعی قفل است.</div>
      <div class="db-grid">
        <div>اونس جهانی<div class="db-big" id="db-ounce">—</div><small id="db-ounce-age"></small></div>
        <div>طلای آب‌شدهٔ دریا<div class="db-big" id="db-darya">—</div><small id="db-demo-state"></small></div>
        <div>حرکت اونس در بازه<div class="db-big" id="db-move">—</div><small>دلار</small></div>
        <div>تأخیر برآوردی دریا<div class="db-big" id="db-lag">—</div><small id="db-lag-note">در حال جمع‌آوری داده</small></div>
      </div>
      <div class="db-presets" id="db-presets"></div>
      <label>حالت حجم
        <select id="db-volumeMode"><option value="manual">دستی</option><option value="auto">خودکار بر اساس ریسک</option></select></label>
      <div class="db-fields">
        <label>حجم دستی<input id="db-manualVolume" type="number" step="0.1" min="0"></label>
        <label>ریسک ٪<input id="db-riskPercent" type="number" step="0.1" min="0"></label>
        <label>موجودی دمو (تومان)<input id="db-balanceToman" type="number" step="1000" min="0"></label>
        <label>حد سود (تومان)<input id="db-takeProfitToman" type="number" step="1000" min="0"></label>
        <label>حد ضرر (تومان)<input id="db-stopLossToman" type="number" step="1000" min="0"></label>
        <label>آستانهٔ حرکت اونس $<input id="db-ounceMoveUsd" type="number" step="0.1" min="0"></label>
        <label>بازهٔ سنجش (ثانیه)<input id="db-lookbackSeconds" type="number" step="5" min="5"></label>
        <label>ارزش هر خط (تومان)<input id="db-valuePerLineToman" type="number" step="500" min="0"></label>
      </div>
      <label class="db-check"><input type="checkbox" id="db-dryRun"> اجرای خشک (بدون کلیک) — برای تست اول روشن بماند</label>
      <div class="db-actions">
        <button id="db-start" class="db-go">▶ شروع (Alt+S)</button>
        <button id="db-stop" class="db-danger">■ توقف اضطراری (Alt+X)</button>
      </div>
      <div class="db-status" id="db-status">آماده. اول کالیبراسیون را کامل کن، بعد شروع بزن.</div>
      <details><summary>کالیبراسیون صفحهٔ دمو (یک‌بار)</summary>
        <p>روی هر دکمه بزن، بعد روی همان عنصر در صفحهٔ دمو کلیک کن. رمزت را وارد نکن؛ خودت وارد حساب شو.</p>
        <div class="db-pick">
          <button data-pick="price">قیمت آب‌شده</button>
          <button data-pick="buy">دکمهٔ خرید</button>
          <button data-pick="sell">دکمهٔ فروش</button>
          <button data-pick="close">دکمهٔ بستن</button>
          <button data-pick="volume">ورودی حجم</button>
        </div>
        <div id="db-sel-state"></div>
      </details>
      <div class="db-log" id="db-log"></div>
    </div>`;
  document.documentElement.appendChild(panel);
  const $ = (id) => panel.querySelector("#" + id);
  const log = (msg) => {
    const el = document.createElement("div");
    el.textContent = new Date().toLocaleTimeString("fa-IR") + " — " + msg;
    $("db-log").prepend(el);
    while ($("db-log").children.length > 30) $("db-log").lastChild.remove();
  };
  const status = (msg) => { $("db-status").textContent = msg; };

  function selectorFor(el) {
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let node = el;
    while (node && node !== document.body && parts.length < 5) {
      let part = node.tagName.toLowerCase();
      if (node.className && typeof node.className === "string") {
        const cls = node.className.trim().split(/\s+/).filter((c) => !c.startsWith("db-")).slice(0, 2);
        if (cls.length) part += "." + cls.map((c) => CSS.escape(c)).join(".");
      }
      const parent = node.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part); node = node.parentElement;
    }
    return parts.join(" > ");
  }
  function selState() {
    const names = { price: "قیمت", buy: "خرید", sell: "فروش", close: "بستن", volume: "حجم" };
    $("db-sel-state").textContent = Object.keys(names)
      .map((k) => names[k] + ": " + (cfg.selectors[k] ? "✓" : "تنظیم نشده")).join(" | ");
  }
  panel.querySelectorAll("[data-pick]").forEach((b) => b.addEventListener("click", () => {
    pickFor = b.dataset.pick;
    status("حالا روی عنصر «" + b.textContent + "» در صفحهٔ دمو کلیک کن…");
  }));
  document.addEventListener("click", (e) => {
    if (!pickFor || panel.contains(e.target)) return;
    e.preventDefault(); e.stopPropagation();
    cfg.selectors[pickFor] = selectorFor(e.target);
    log("کالیبراسیون «" + pickFor + "» ذخیره شد: " + cfg.selectors[pickFor]);
    pickFor = null; selState(); save(); readDarya();
  }, true);

  const FIELDS = ["manualVolume", "riskPercent", "balanceToman", "takeProfitToman", "stopLossToman", "ounceMoveUsd", "lookbackSeconds", "valuePerLineToman"];
  function fill() {
    FIELDS.forEach((f) => { $("db-" + f).value = cfg[f]; });
    $("db-volumeMode").value = cfg.volumeMode;
    $("db-dryRun").checked = cfg.dryRun;
    const box = $("db-presets"); box.innerHTML = "";
    cfg.presets.forEach((p, i) => {
      const b = document.createElement("button");
      b.textContent = p.name; b.title = "حجم " + p.volume + " | سود " + fa(p.tp) + " | ضرر " + fa(p.sl);
      b.addEventListener("click", () => {
        cfg.manualVolume = p.volume; cfg.takeProfitToman = p.tp;
        cfg.stopLossToman = p.sl; cfg.ounceMoveUsd = p.move;
        fill(); save(); log("مقدار آمادهٔ «" + p.name + "» اعمال شد؛ قابل ویرایش است.");
      });
      box.appendChild(b);
    });
    selState();
  }
  function readCfg() {
    FIELDS.forEach((f) => { cfg[f] = parseFloat($("db-" + f).value) || 0; });
    cfg.volumeMode = $("db-volumeMode").value;
    cfg.dryRun = $("db-dryRun").checked;
  }
  function save() { readCfg(); try { chrome.storage.local.set({ daryaBotCfg: cfg }); } catch (e) { /* بیرون افزونه */ } }
  panel.querySelectorAll("input,select").forEach((el) => el.addEventListener("change", save));

  function demoOk() {
    return (document.body.innerText || "").includes(cfg.demoMarker);
  }
  function readDarya() {
    const sel = cfg.selectors.price;
    if (!sel) { darya = null; }
    else {
      const el = document.querySelector(sel);
      darya = el ? window.DaryaBot.parseNumber(el.innerText || el.value) : null;
    }
    $("db-darya").textContent = fa(darya);
    $("db-demo-state").textContent = demoOk() ? "نشانهٔ دمو ✓" : "نشانهٔ دمو پیدا نشد ✗";
    return darya;
  }
  async function fetchOunce() {
    const r = await fetch("https://api.gold-api.com/price/XAU", { cache: "no-store" });
    const data = await r.json();
    const p = data.price != null ? data.price : data.Price;
    if (p == null) throw new Error("پاسخ منبع اونس نامعتبر است");
    ounce = parseFloat(p); ounceAt = Date.now();
    $("db-ounce").textContent = fa(ounce, 2);
  }
  function clickSel(key) {
    if (!demoOk()) { log("نشانهٔ دمو ناپدید شد؛ کلیک انجام نشد و ربات متوقف شد."); emergency(); return false; }
    const el = document.querySelector(cfg.selectors[key] || "");
    if (!el) { log("عنصر «" + key + "» پیدا نشد؛ کلیک انجام نشد."); return false; }
    el.click(); return true;
  }
  function setVolume(vol) {
    const el = cfg.selectors.volume && document.querySelector(cfg.selectors.volume);
    if (!el) return;
    el.focus();
    document.execCommand("selectAll", false, null);
    document.execCommand("insertText", false, String(vol));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  async function tick() {
    try {
      if (Date.now() - ounceAt > 10000) await fetchOunce();
      $("db-ounce-age").textContent = "آخرین به‌روزرسانی منبع: حدود ۳۰ ثانیه‌ای";
      readDarya();
      if (ounce == null || darya == null) { status("قیمت اونس یا دریا خوانده نشد؛ کالیبراسیون قیمت را چک کن."); return; }
      const res = strat.onTick(ounce, darya);
      const hist = strat.history;
      $("db-move").textContent = hist.length > 1 ? fa(ounce - hist[0].ounce, 2) : "—";
      const lag = strat.lagEstimate();
      $("db-lag").textContent = lag ? fa(lag.lag) + " ثانیه" : "—";
      $("db-lag-note").textContent = lag ? "برآوردی، قطعیت ندارد" : "در حال جمع‌آوری داده";
      const pos = strat.position;
      status((cfg.dryRun ? "[اجرای خشک] " : "[دمو] ") + res.reason +
        (pos ? " | موقعیت باز: " + (pos.side === "buy" ? "خرید" : "فروش") + " حجم " + pos.volume : " | موقعیت باز نیست"));
      if (res.action !== "none" && res.action !== "hold") log(res.action + " — " + res.reason);
      if (cfg.dryRun) return;
      if (res.action === "open_buy" || res.action === "open_sell") {
        setVolume(strat.position ? strat.position.volume : cfg.manualVolume);
        clickSel(res.action === "open_buy" ? "buy" : "sell");
      } else if (res.action === "close") clickSel("close");
    } catch (e) { status("خطا: " + e.message); }
  }
  function start() {
    if (running) return;
    readCfg(); save();
    if (!demoOk()) { status("نشانهٔ «دمو» در صفحه نیست؛ برای ایمنی شروع نمی‌کنم. حساب دمو را باز کن."); return; }
    if (!cfg.selectors.price) { status("اول قیمت آب‌شده را کالیبره کن."); return; }
    if (!cfg.dryRun && (!cfg.selectors.buy || !cfg.selectors.sell || !cfg.selectors.close)) {
      status("برای کلیک واقعی در دمو، دکمه‌های خرید، فروش و بستن را کالیبره کن؛ یا اجرای خشک را روشن نگه دار."); return;
    }
    strat = new window.DaryaBot.Strategy(cfg);
    running = true;
    $("db-start").textContent = "● در حال پایش…";
    log("شروع پایش" + (cfg.dryRun ? " (اجرای خشک، بدون کلیک)" : " (دمو)"));
    tick();
    timer = setInterval(tick, 2000);
  }
  function emergency() {
    if (strat) {
      const res = strat.emergencyStop();
      if (res.action === "close" && !cfg.dryRun) clickSel("close");
      log("توقف اضطراری" + (res.action === "close" ? "؛ موقعیت بسته شد" : ""));
    }
    running = false;
    if (timer) clearInterval(timer);
    timer = null;
    $("db-start").textContent = "▶ شروع (Alt+S)";
    status("متوقف شد.");
  }
  $("db-start").addEventListener("click", start);
  $("db-stop").addEventListener("click", emergency);
  $("db-min").addEventListener("click", () => panel.classList.toggle("db-collapsed"));
  document.addEventListener("keydown", (e) => {
    if (!e.altKey) return;
    if (e.code === "KeyS") { e.preventDefault(); start(); }
    if (e.code === "KeyX") { e.preventDefault(); emergency(); }
  });
  try {
    chrome.storage.local.get("daryaBotCfg", (data) => {
      if (data && data.daryaBotCfg) cfg = Object.assign({}, DEFAULTS, data.daryaBotCfg);
      fill(); readDarya();
    });
  } catch (e) { fill(); readDarya(); }
  setInterval(readDarya, 3000);
})();
