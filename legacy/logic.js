// منطق مشترک ربات؛ همان قانون نسخهٔ پایتون، بدون دادهٔ ساختگی.
(function (root) {
  "use strict";
  function parseNumber(text) {
    if (text == null) return null;
    let s = String(text)
      .replace(/[۰-۹]/g, (c) => "۰۱۲۳۴۵۶۷۸۹".indexOf(c))
      .replace(/[٠-٩]/g, (c) => "٠١٢٣٤٥٦٧٨٩".indexOf(c))
      .replace(/[,٬\s]/g, "");
    const m = s.match(/-?\d+(?:\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  }
  function volume(cfg) {
    if (cfg.volumeMode === "manual") return cfg.manualVolume;
    if (!(cfg.balanceToman > 0) || !(cfg.valuePerLineToman > 0)) return 0;
    const risk = (cfg.balanceToman * cfg.riskPercent) / 100;
    const lines = Math.max(1, cfg.stopLossToman / cfg.valuePerLineToman);
    return Math.max(0, Math.round((risk / (lines * cfg.valuePerLineToman)) * 1000) / 1000);
  }
  class Strategy {
    constructor(cfg) {
      this.cfg = cfg; this.history = []; this.position = null;
      this.lastClose = -1e18; this.tradesToday = 0; this.pnlToday = 0;
      this.stopped = false; this.samples = [];
    }
    pnl(darya) {
      if (!this.position) return 0;
      const dir = this.position.side === "buy" ? 1 : -1;
      return dir * (darya - this.position.entry) * this.cfg.valuePerLineToman * this.position.volume;
    }
    lagEstimate() {
      // برآورد سادهٔ تأخیر: همبستگی حرکت اونس و دریا در تأخیرهای ۰ تا ۱۲۰ ثانیه.
      if (this.samples.length < 20) return null;
      let best = null;
      for (let lag = 0; lag <= 120; lag += 5) {
        const pairs = [];
        for (const s of this.samples) {
          const t = this.samples.find((x) => Math.abs(x.t - (s.t + lag * 1000)) < 2600);
          if (t) pairs.push([s.ounce, t.darya]);
        }
        if (pairs.length < 10) continue;
        const mo = pairs.reduce((a, p) => a + p[0], 0) / pairs.length;
        const md = pairs.reduce((a, p) => a + p[1], 0) / pairs.length;
        let num = 0, do2 = 0, dd2 = 0;
        for (const [x, y] of pairs) { num += (x - mo) * (y - md); do2 += (x - mo) ** 2; dd2 += (y - md) ** 2; }
        const den = Math.sqrt(do2 * dd2);
        if (den > 0) { const c = num / den; if (!best || c > best.corr) best = { lag, corr: c }; }
      }
      return best;
    }
    onTick(ounce, darya, now) {
      now = now || Date.now();
      this.samples.push({ t: now, ounce, darya });
      if (this.samples.length > 2000) this.samples.shift();
      this.history.push({ t: now, ounce, darya });
      while (this.history.length && now - this.history[0].t > this.cfg.lookbackSeconds * 1000) this.history.shift();
      if (this.stopped) return { action: "none", reason: "توقف اضطراری فعال است" };
      if (this.position) {
        const p = this.pnl(darya), held = (now - this.position.openedAt) / 1000;
        let reason = null;
        if (p >= this.cfg.takeProfitToman) reason = "حد سود";
        else if (p <= -this.cfg.stopLossToman) reason = "حد ضرر";
        else if (held >= this.cfg.maxHoldSeconds) reason = "سقف زمانی ۱۰ دقیقه";
        if (reason) {
          this.pnlToday += p; this.position = null; this.lastClose = now;
          return { action: "close", reason: reason + "؛ سود/زیان تقریبی " + Math.round(p).toLocaleString("fa-IR") + " تومان" };
        }
        return { action: "hold", reason: "سود/زیان تقریبی " + Math.round(p).toLocaleString("fa-IR") + " تومان؛ " + Math.round(held) + " ثانیه" };
      }
      if (now - this.lastClose < this.cfg.cooldownSeconds * 1000) return { action: "none", reason: "دورهٔ آرامش پس از معامله" };
      if (this.tradesToday >= this.cfg.maxTradesPerDay) return { action: "none", reason: "سقف معاملات روزانه" };
      if (this.cfg.dailyLossLimitToman && this.pnlToday <= -this.cfg.dailyLossLimitToman) return { action: "none", reason: "سقف زیان روزانه" };
      if (this.history.length < 2) return { action: "none", reason: "دادهٔ کافی نیست" };
      const move = ounce - this.history[0].ounce;
      if (Math.abs(move) < this.cfg.ounceMoveUsd) return { action: "none", reason: "حرکت اونس کمتر از آستانه است" };
      const side = move > 0 ? "buy" : "sell";
      const vol = volume(this.cfg);
      if (!(vol > 0)) return { action: "none", reason: "حجم معتبر نیست" };
      this.position = { side, entry: darya, openedAt: now, volume: vol };
      this.tradesToday += 1;
      return { action: "open_" + side, reason: "حرکت اونس " + move.toFixed(2) + " دلار در " + this.cfg.lookbackSeconds + " ثانیه؛ حجم " + vol };
    }
    emergencyStop() {
      this.stopped = true;
      if (this.position) { this.position = null; return { action: "close", reason: "توقف اضطراری" }; }
      return { action: "none", reason: "توقف اضطراری" };
    }
  }
  const api = { parseNumber, volume, Strategy };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.DaryaBot = api;
})(typeof window !== "undefined" ? window : globalThis);
