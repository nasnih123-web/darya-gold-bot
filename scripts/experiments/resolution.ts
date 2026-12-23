/**
 * Resolution experiment (spec §5.2): how well can a ~30 s XAU feed resolve short lags?
 * Uses ONLY the FIXTURE synthetic generator (src/tests/fixtures/synthetic-market.ts).
 * Run: npx esbuild scripts/experiments/resolution.ts --bundle --platform=node --outfile=/tmp/res.cjs && node /tmp/res.cjs
 */
import { DEFAULT_LAG_CONFIG, estimateLag } from "../../src/core/latency/lag";
import { synthMarket } from "../../src/tests/fixtures/synthetic-market";
import { walkForward, DEFAULT_WALK_FORWARD } from "../../src/core/simulation/sim";

const cfg = { ...DEFAULT_LAG_CONFIG, bootstrapIterations: 100 };
const rows: string[] = ["| انتشار اونس (ث) | تأخیر واقعی (ث) | تأخیر از انتشار (ث، ۳ بذر) | تأخیر ضمنی از حرکت = +C/2 (ث) | بازهٔ ۹۰٪ (ث) | رویداد معتبر | وضعیت | پرچم‌ها |", "|---|---|---|---|---|---|---|---|"];
for (const pub of [30, 5]) {
  for (const lag of [0, 5, 10, 20, 30, 60, 90]) {
    const ests: number[] = [];
    const impl: number[] = [];
    let last = "";
    for (const seed of [1, 2, 3]) {
      const { xau, darya } = synthMarket({ seconds: 8 * 3600, trueLagS: lag, beta: 10, publishEveryS: pub, deliveryDelayS: 3, volPerS: 0.08, noiseLines: 0.5, seed });
      const e = estimateLag(xau, darya, 0, cfg);
      if (e.lagMs !== null) ests.push(e.lagMs / 1000);
      if (e.impliedLagVsMoveMs !== null) impl.push(e.impliedLagVsMoveMs / 1000);
      if (seed === 1) last = `${e.intervalMs ? `${(e.intervalMs[0] / 1000).toFixed(1)}–${(e.intervalMs[1] / 1000).toFixed(1)}` : "—"} | ${e.validEvents} | ${e.confidence} | ${e.flags.join(", ") || "—"}`;
    }
    rows.push(`| ${pub} | ${lag} | ${ests.map((x) => x.toFixed(1)).join(" / ") || "—"} | ${impl.map((x) => x.toFixed(1)).join(" / ") || "—"} | ${last} |`);
  }
}
console.log(rows.join("\n"));

const { xau, darya } = synthMarket({ seconds: 12 * 3600, trueLagS: 90, beta: 10, publishEveryS: 30, deliveryDelayS: 3, volPerS: 0.35, noiseLines: 0.5, seed: 21 });
for (const [spread, vol] of [[12, 0.35], [3, 0.35], [12, 1.2]] as const) {
  const m = vol === 0.35 ? { xau, darya } : synthMarket({ seconds: 12 * 3600, trueLagS: 90, beta: 10, publishEveryS: 30, deliveryDelayS: 3, volPerS: vol, noiseLines: 0.5, seed: 21 });
  const r = walkForward(m.xau, m.darya, 0, { ...DEFAULT_WALK_FORWARD, lagCfg: cfg, dataSource: "FIXTURE_TEST_DATA", cost: { ...DEFAULT_WALK_FORWARD.cost, roundTripSpreadLines: spread } });
  const f = (s: typeof r.test) => `فرصت ${s.opportunities} | سیگنال ${s.signals} | رد ${s.rejected} | معامله ${s.tradeCount} | ناخالص ${Math.round(s.grossToman)} | هزینه ${Math.round(s.costToman)} | خالص ${Math.round(s.netToman)} | افت ${Math.round(s.maxDrawdownToman)} | نگهداری ${s.avgHoldMs === null ? "—" : Math.round(s.avgHoldMs / 1000) + "ث"} | موفقیت ${s.winRate === null ? "—" : (s.winRate * 100).toFixed(0) + "٪"} | امید ${s.expectancyToman === null ? "—" : Math.round(s.expectancyToman)} | خطای پیش‌بینی MAE ${s.predictionError.maeLines?.toFixed(1) ?? "—"} خط`;
  console.log(`\nSPREAD=${spread} VOL=${vol} lag=${r.lagTrain.lagMs} conf=${r.lagTrain.confidence} beta=${r.params.betaLinesPerUsd.toFixed(2)} capture ${r.captureUpdate.from}->${r.captureUpdate.to} (${r.captureUpdate.reason})`);
  console.log("train: " + f(r.train));
  console.log("validation: " + f(r.validation));
  console.log("test: " + f(r.test));
  console.log("rejections(test): " + JSON.stringify(r.test.rejectionsByReason));
  console.log("activate: " + r.activation.activate + " :: " + r.activation.reasonsFa.join(" | "));
  console.log("warnings: " + r.test.limitWarningsFa.join(" | "));
}
