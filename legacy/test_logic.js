const assert = require("assert");
const { parseNumber, volume, Strategy } = require("./logic.js");
const base = { volumeMode: "manual", manualVolume: 1, riskPercent: 1, balanceToman: 0,
  takeProfitToman: 70000, stopLossToman: 30000, ounceMoveUsd: 1, lookbackSeconds: 60,
  valuePerLineToman: 22000, maxHoldSeconds: 600, cooldownSeconds: 0,
  maxTradesPerDay: 20, dailyLossLimitToman: 0 };
assert.strictEqual(parseNumber("۱۲٬۳۴۵ تومان"), 12345);
let s = new Strategy(base);
assert.strictEqual(s.onTick(3600, 100, 1000000).action, "none");
assert.strictEqual(s.onTick(3602, 100, 1030000).action, "open_buy");
assert.strictEqual(s.onTick(3602, 104, 1040000).action, "close"); // حد سود
let s2 = new Strategy(base);
s2.onTick(3600, 100, 0); s2.onTick(3602, 100, 10000);
assert.strictEqual(s2.onTick(3602, 100, 611000).action, "close"); // سقف ۱۰ دقیقه
assert.strictEqual(volume({ ...base, volumeMode: "auto", balanceToman: 0 }), 0);
let s3 = new Strategy(base);
s3.onTick(3600, 100, 0); s3.onTick(3598, 100, 10000);
assert.strictEqual(s3.position.side, "sell");
assert.strictEqual(s3.emergencyStop().action, "close");
console.log("همهٔ تست‌های افزونه پاس شدند");
