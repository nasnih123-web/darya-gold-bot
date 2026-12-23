/**
 * Dry-run simulation (spec §18). HYPOTHETICAL trades only: pure functions over logged series.
 * Nothing here can reach the page; the report is labelled SIMULATION and must never be mixed
 * with real demo results (which come only from the page's portfolio value, spec §7.3).
 *
 * Decision points are the moments an XAU change became KNOWN (received). At each point only data
 * known by then is used (as-of lookups). Entry happens after an execution delay at the Darya price
 * then visible; exits by TP / SL on NET PnL, max hold, or end of data. Costs use the THEORETICAL
 * basis (displayed indicative prices + round-trip spread counted exactly once), because executable
 * bid/ask are not logged yet.
 *
 * Walk-forward: train (fit lag/β) → validation (conservative capture update, first gate) → test
 * (out-of-sample, frozen parameters, second gate). A model is never activated on training results.
 */
import { asOfIndex, type SeriesPoint } from "../market-data/align";
import { classifyFreshness } from "../market-data/ounce";
import { computePnl, DEFAULT_COST_CONFIG, linesToToman, roundTripCostLines, type CostConfig } from "../accounting/costs";
import { computeFairValue, updateCapture, PRIOR_PARAMS, type FairValueParams } from "../fair-value/model";
import { RESEARCH_SIM_SIGNAL_CONFIG, evaluateSignal, revalidate, type RejectionReason, type SignalConfig, type Direction } from "../strategy/signal";
import { estimateLag, DEFAULT_LAG_CONFIG, type LagConfig, type LagEstimate } from "../latency/lag";

export interface ExitConfig {
  readonly takeProfitToman: number; // per volume 1, scaled by volume
  readonly stopLossToman: number;
  readonly maxHoldMs: number;
}
export const DEFAULT_EXIT: ExitConfig = { takeProfitToman: 500_000, stopLossToman: 300_000, maxHoldMs: 10 * 60_000 };

export interface SimConfig {
  readonly params: FairValueParams;
  readonly lag: Pick<LagEstimate, "lagMs" | "intervalMs" | "confidence" | "oos">;
  readonly cost: CostConfig;
  readonly displayedSpreadLines: number | null;
  readonly signal: SignalConfig;
  readonly exit: ExitConfig;
  readonly execDelayMs: number;
  readonly volume: number;
  readonly startT: number;
  readonly endT: number;
  /** Trading-day timezone offset in minutes for by-hour stats (Asia/Tehran = +210, no DST). */
  readonly tzOffsetMin: number;
  /** |XAU move over the prior 30 min| thresholds (USD) splitting LOW/MID/HIGH regimes, fixed from training. */
  readonly regimeThresholds: readonly [number, number];
}

export type ExitReason = "TAKE_PROFIT" | "STOP_LOSS" | "MAX_HOLD" | "DATA_END";
export type Regime = "LOW_VOL" | "MID_VOL" | "HIGH_VOL";

export interface SimTrade {
  readonly provenance: "SIMULATION";
  readonly id: string;
  readonly direction: Direction;
  readonly volume: number;
  readonly entryT: number;
  readonly exitT: number;
  readonly entryPrice: number;
  readonly entryKind: "DISPLAYED_INDICATIVE";
  readonly exitPrice: number;
  readonly exitKind: "DISPLAYED_INDICATIVE";
  readonly grossToman: number;
  readonly costToman: number;
  readonly netToman: number;
  readonly exitReason: ExitReason;
  readonly holdMs: number;
  readonly regime: Regime;
  readonly predictedRemainingLines: number;
  readonly realisedMoveLines: number; // signed in trade direction over the expected reaction window
}

export interface Bucket {
  readonly trades: number;
  readonly netToman: number;
  readonly winRate: number | null;
}

export interface SimReport {
  readonly provenance: "SIMULATION";
  readonly startT: number;
  readonly endT: number;
  readonly opportunities: number;
  readonly signals: number;
  readonly rejected: number;
  readonly rejectionsByReason: Readonly<Partial<Record<RejectionReason, number>>>;
  readonly cancelledBeforeEntry: Readonly<Record<"EXPIRED" | "XAU_REVERSED", number>>;
  readonly trades: readonly SimTrade[];
  readonly tradeCount: number;
  readonly grossToman: number;
  readonly costToman: number;
  readonly netToman: number;
  readonly maxDrawdownToman: number;
  readonly avgHoldMs: number | null;
  readonly winRate: number | null;
  readonly expectancyToman: number | null;
  /** One-sided 95 % lower bound of the mean net per trade (normal approx.). */
  readonly expectancyLowerBoundToman: number | null;
  readonly byHour: Readonly<Record<string, Bucket>>;
  readonly byRegime: Readonly<Record<Regime, Bucket>>;
  readonly predictionError: { readonly n: number; readonly maeLines: number | null; readonly rmseLines: number | null; readonly biasLines: number | null };
  readonly limitWarningsFa: readonly string[];
  readonly notesFa: readonly string[];
}

const valueKnownAt = (s: readonly SeriesPoint[], t: number): number | null => {
  const i = asOfIndex(s, t);
  return i < 0 ? null : (s[i] as SeriesPoint).v;
};

/** Spec §9: TP/SL must clear the round-trip cost; otherwise warn (and entry should be refused). */
export function checkLimits(exit: ExitConfig, cost: CostConfig, displayedSpread: number | null, volume: number): string[] {
  const c = linesToToman(roundTripCostLines("THEORETICAL", cost, displayedSpread), volume, cost);
  const m = linesToToman(cost.safetyMarginLines, volume, cost);
  const w: string[] = [];
  if (exit.takeProfitToman * volume <= c + m) w.push(`حد سود (${exit.takeProfitToman * volume}) از هزینهٔ رفت‌وبرگشت به‌علاوهٔ حاشیه (${c + m}) بیشتر نیست.`);
  if (exit.stopLossToman * volume <= c) w.push(`حد ضرر (${exit.stopLossToman * volume}) از هزینهٔ رفت‌وبرگشت (${c}) کمتر یا برابر است؛ با مبنای خالص، معامله تقریباً بلافاصله به حد ضرر می‌رسد.`);
  else if (exit.stopLossToman * volume < 1.5 * c) w.push(`حد ضرر فقط ${exit.stopLossToman * volume - c} تومان بالاتر از هزینهٔ رفت‌وبرگشت است؛ نوسان عادی ممکن است آن را فعال کند.`);
  return w;
}

function regimeOf(xau: readonly SeriesPoint[], t: number, th: readonly [number, number]): Regime {
  const now = valueKnownAt(xau, t);
  const before = valueKnownAt(xau, t - 30 * 60_000);
  const mv = now !== null && before !== null ? Math.abs(now - before) : 0;
  return mv < th[0] ? "LOW_VOL" : mv < th[1] ? "MID_VOL" : "HIGH_VOL";
}

export function regimeThresholdsFrom(xau: readonly SeriesPoint[], startT: number, endT: number): [number, number] {
  const mv: number[] = [];
  for (const p of xau) {
    if (p.t < startT || p.t > endT) continue;
    const b = valueKnownAt(xau, p.known - 30 * 60_000);
    if (b !== null) mv.push(Math.abs(p.v - b));
  }
  mv.sort((a, b) => a - b);
  if (mv.length < 3) return [1, 3];
  return [mv[Math.floor(mv.length / 3)] as number, mv[Math.floor((2 * mv.length) / 3)] as number];
}

function bucket(ts: readonly SimTrade[]): Bucket {
  const wins = ts.filter((t) => t.netToman > 0).length;
  return { trades: ts.length, netToman: ts.reduce((s, t) => s + t.netToman, 0), winRate: ts.length ? wins / ts.length : null };
}

export function simulate(xau: readonly SeriesPoint[], darya: readonly SeriesPoint[], cfg: SimConfig): SimReport {
  const rej: Partial<Record<RejectionReason, number>> = {};
  const cancelled = { EXPIRED: 0, XAU_REVERSED: 0 };
  const trades: SimTrade[] = [];
  let opportunities = 0;
  let signals = 0;
  let rejected = 0;
  let busyUntil = Number.NEGATIVE_INFINITY;
  const costLines = roundTripCostLines("THEORETICAL", cfg.cost, cfg.displayedSpreadLines);
  const lastDaryaT = darya[darya.length - 1]?.t ?? Number.NEGATIVE_INFINITY;

  for (let k = 1; k < xau.length; k++) {
    const prev = xau[k - 1] as SeriesPoint;
    const ev = xau[k] as SeriesPoint;
    if (ev.v === prev.v) continue; // only XAU changes are opportunities
    const now = ev.known;
    if (now < cfg.startT || now > cfg.endT) continue;
    opportunities += 1;
    const fv = computeFairValue({ nowUtcMs: now, xau, darya, params: cfg.params });
    if (!fv.ok) {
      rejected += 1;
      rej.DARYA_STALE = (rej.DARYA_STALE ?? 0) + 1;
      continue;
    }
    const dNow = valueKnownAt(darya, now);
    const dPrev = valueKnownAt(darya, prev.t);
    const decision = evaluateSignal(
      {
        nowUtcMs: now,
        ounceFreshness: classifyFreshness({ updatedAtUtcMs: ev.t }, now),
        xauChangeKnownAt: ev.known,
        xauChangePublishedAt: ev.t,
        fair: fv.value,
        lag: cfg.lag,
        daryaChangeSinceAnchor: dNow !== null && dPrev !== null ? (dNow - dPrev) * Math.sign(fv.value.residualLines || 1) : 0,
        roundTripCostLines: costLines,
        safetyMarginLines: cfg.cost.safetyMarginLines,
        accountValid: true, // account/margin checks are not simulated (no page data); see notes
        positionFlat: now >= busyUntil,
      },
      cfg.signal,
    );
    if (!decision.signal) {
      rejected += 1;
      for (const r of decision.rejections) rej[r] = (rej[r] ?? 0) + 1;
      continue;
    }
    signals += 1;
    const s = decision.signal;
    const tEntry = now + cfg.execDelayMs;
    const xauAtEntry = valueKnownAt(xau, tEntry);
    const rv = revalidate(s, tEntry, xauAtEntry === null ? 0 : xauAtEntry - s.xauPrice);
    if (!rv.ok) {
      cancelled[rv.reason] += 1;
      continue;
    }
    const entry = valueKnownAt(darya, tEntry);
    if (entry === null) continue;
    const dir = s.direction === "BUY" ? 1 : -1;
    const pnlAt = (price: number) =>
      computePnl({ side: s.direction, entry: { value: entry, kind: "DISPLAYED_INDICATIVE" }, exit: { value: price, kind: "DISPLAYED_INDICATIVE" }, volume: cfg.volume }, cfg.cost, cfg.displayedSpreadLines);
    let exitT = tEntry;
    let exitPrice = entry;
    let reason: ExitReason = "DATA_END";
    const deadline = tEntry + cfg.exit.maxHoldMs;
    let j = asOfIndex(darya, tEntry) + 1;
    for (; j < darya.length; j++) {
      const p = darya[j] as SeriesPoint;
      if (p.t > deadline) break;
      const net = pnlAt(p.v).netToman;
      if (net >= cfg.exit.takeProfitToman * cfg.volume) {
        exitT = p.t;
        exitPrice = p.v;
        reason = "TAKE_PROFIT";
        break;
      }
      if (net <= -cfg.exit.stopLossToman * cfg.volume) {
        exitT = p.t;
        exitPrice = p.v;
        reason = "STOP_LOSS";
        break;
      }
    }
    if (reason === "DATA_END") {
      if (deadline <= lastDaryaT) {
        exitT = deadline;
        exitPrice = valueKnownAt(darya, deadline) ?? entry;
        reason = "MAX_HOLD";
      } else {
        exitT = lastDaryaT;
        exitPrice = valueKnownAt(darya, lastDaryaT) ?? entry;
      }
    }
    const pnl = pnlAt(exitPrice);
    const windowEnd = s.xauPublishedAtUtcMs + s.lagIntervalMs[1];
    const dEnd = valueKnownAt(darya, Math.max(windowEnd, tEntry));
    busyUntil = exitT;
    trades.push({
      provenance: "SIMULATION",
      id: `sim-${tEntry}`,
      direction: s.direction,
      volume: cfg.volume,
      entryT: tEntry,
      exitT,
      entryPrice: entry,
      entryKind: "DISPLAYED_INDICATIVE",
      exitPrice,
      exitKind: "DISPLAYED_INDICATIVE",
      grossToman: pnl.grossToman,
      costToman: pnl.spreadCostToman + pnl.otherCostToman,
      netToman: pnl.netToman,
      exitReason: reason,
      holdMs: exitT - tEntry,
      regime: regimeOf(xau, now, cfg.regimeThresholds),
      predictedRemainingLines: Math.abs(s.expectedRemainingLines),
      realisedMoveLines: dEnd === null ? 0 : dir * (dEnd - entry),
    });
  }

  let cum = 0;
  let peak = 0;
  let mdd = 0;
  for (const t of trades) {
    cum += t.netToman;
    peak = Math.max(peak, cum);
    mdd = Math.max(mdd, peak - cum);
  }
  const n = trades.length;
  const net = trades.reduce((s, t) => s + t.netToman, 0);
  const mean = n ? net / n : null;
  const sd = n > 1 && mean !== null ? Math.sqrt(trades.reduce((s, t) => s + (t.netToman - mean) ** 2, 0) / (n - 1)) : null;
  const byHour: Record<string, SimTrade[]> = {};
  for (const t of trades) {
    const h = String(new Date(t.entryT + cfg.tzOffsetMin * 60_000).getUTCHours()).padStart(2, "0");
    (byHour[h] ??= []).push(t);
  }
  const errs = trades.map((t) => t.realisedMoveLines - t.predictedRemainingLines);
  const notes = [
    "همهٔ معاملات این گزارش فرضی‌اند (SIMULATION) و هیچ کلیکی انجام نشده است؛ با نتیجهٔ واقعی دمو اشتباه گرفته نشوند.",
    "قیمت‌های ورود/خروج «نمایشی» هستند؛ اسپرد رفت‌وبرگشت دقیقاً یک بار کسر شده است.",
    "کنترل حساب (وجه تضمین/پرتفو) در شبیه‌سازی شبیه‌سازی نشده است.",
  ];
  return {
    provenance: "SIMULATION",
    startT: cfg.startT,
    endT: cfg.endT,
    opportunities,
    signals,
    rejected,
    rejectionsByReason: rej,
    cancelledBeforeEntry: cancelled,
    trades,
    tradeCount: n,
    grossToman: trades.reduce((s, t) => s + t.grossToman, 0),
    costToman: trades.reduce((s, t) => s + t.costToman, 0),
    netToman: net,
    maxDrawdownToman: mdd,
    avgHoldMs: n ? trades.reduce((s, t) => s + t.holdMs, 0) / n : null,
    winRate: n ? trades.filter((t) => t.netToman > 0).length / n : null,
    expectancyToman: mean,
    expectancyLowerBoundToman: mean !== null && sd !== null ? mean - (1.645 * sd) / Math.sqrt(n) : null,
    byHour: Object.fromEntries(Object.entries(byHour).sort().map(([h, ts]) => [h, bucket(ts)])),
    byRegime: { LOW_VOL: bucket(trades.filter((t) => t.regime === "LOW_VOL")), MID_VOL: bucket(trades.filter((t) => t.regime === "MID_VOL")), HIGH_VOL: bucket(trades.filter((t) => t.regime === "HIGH_VOL")) },
    predictionError: {
      n: errs.length,
      maeLines: errs.length ? errs.reduce((s, e) => s + Math.abs(e), 0) / errs.length : null,
      rmseLines: errs.length ? Math.sqrt(errs.reduce((s, e) => s + e * e, 0) / errs.length) : null,
      biasLines: errs.length ? errs.reduce((s, e) => s + e, 0) / errs.length : null,
    },
    limitWarningsFa: checkLimits(cfg.exit, cfg.cost, cfg.displayedSpreadLines, cfg.volume),
    notesFa: notes,
  };
}

export interface WalkForwardConfig {
  readonly fractions: readonly [number, number]; // train end, validation end (of the overlap span)
  readonly lagCfg: LagConfig;
  readonly cost: CostConfig;
  readonly displayedSpreadLines: number | null;
  readonly signal: SignalConfig;
  readonly exit: ExitConfig;
  readonly execDelayMs: number;
  readonly volume: number;
  readonly tzOffsetMin: number;
  readonly minTestTrades: number;
  readonly dataSource: "REAL_LOGGED" | "FIXTURE_TEST_DATA";
}

export const DEFAULT_WALK_FORWARD: WalkForwardConfig = {
  fractions: [0.6, 0.8],
  lagCfg: DEFAULT_LAG_CONFIG,
  cost: DEFAULT_COST_CONFIG,
  displayedSpreadLines: null,
  signal: RESEARCH_SIM_SIGNAL_CONFIG,
  exit: DEFAULT_EXIT,
  execDelayMs: 3_000,
  volume: 1,
  tzOffsetMin: 210,
  minTestTrades: 30,
  dataSource: "REAL_LOGGED",
};

export interface ActivationDecision {
  readonly activate: false | true;
  readonly reasonsFa: readonly string[];
}

export interface WalkForwardReport {
  readonly provenance: "SIMULATION";
  readonly dataSource: WalkForwardConfig["dataSource"];
  readonly split: { readonly trainEnd: number; readonly validationEnd: number; readonly start: number; readonly end: number };
  readonly lagTrain: LagEstimate;
  readonly params: FairValueParams;
  readonly captureUpdate: { readonly from: number; readonly to: number; readonly reason: string };
  readonly train: SimReport; // reference only — never used for activation
  readonly validation: SimReport;
  readonly test: SimReport;
  readonly activation: ActivationDecision;
}

/** Train/validation/OOS walk-forward with an activation gate that ignores training results. */
export function walkForward(xau: readonly SeriesPoint[], darya: readonly SeriesPoint[], nowUtcMs: number, cfg: WalkForwardConfig = DEFAULT_WALK_FORWARD): WalkForwardReport {
  const start = Math.max(xau[0]?.t ?? Infinity, darya[0]?.t ?? Infinity);
  const end = Math.min(xau[xau.length - 1]?.known ?? -Infinity, darya[darya.length - 1]?.t ?? -Infinity);
  const span = end - start;
  const trainEnd = start + span * cfg.fractions[0];
  const valEnd = start + span * cfg.fractions[1];
  const cut = (s: readonly SeriesPoint[], t: number) => s.filter((p) => p.known <= t);
  const lag = estimateLag(cut(xau, trainEnd), cut(darya, trainEnd), nowUtcMs, cfg.lagCfg);
  const calibrated = lag.confidence === "OK" && lag.eventStudy.plateauBeta !== null && lag.eventStudy.plateauBeta > 0 && lag.lagMs !== null;
  const base: FairValueParams = calibrated
    ? { betaLinesPerUsd: lag.eventStudy.plateauBeta as number, betaSource: "CALIBRATED", captureCoefficient: PRIOR_PARAMS.captureCoefficient, captureSource: "PRIOR", lagMs: lag.lagMs as number, predictionRmseLines: lag.oos.rmseLines }
    : { ...PRIOR_PARAMS, lagMs: lag.lagMs ?? 0, predictionRmseLines: lag.oos.rmseLines };
  const th = regimeThresholdsFrom(xau, start, trainEnd);
  const run = (params: FairValueParams, s: number, e: number) =>
    simulate(xau, darya, { params, lag, cost: cfg.cost, displayedSpreadLines: cfg.displayedSpreadLines, signal: cfg.signal, exit: cfg.exit, execDelayMs: cfg.execDelayMs, volume: cfg.volume, startT: s, endT: e, tzOffsetMin: cfg.tzOffsetMin, regimeThresholds: th });
  const train = run(base, start, trainEnd);
  const validation = run(base, trainEnd, valEnd);
  const ratios = validation.trades.filter((t) => t.predictedRemainingLines > 0).map((t) => t.realisedMoveLines / t.predictedRemainingLines);
  const upd = updateCapture(base.captureCoefficient, ratios);
  const finalParams: FairValueParams = { ...base, captureCoefficient: upd.value, captureSource: upd.changed ? "CALIBRATED" : base.captureSource };
  const test = run(finalParams, valEnd, end);

  const reasons: string[] = [];
  if (!calibrated) reasons.push(`مدل تأخیر در دادهٔ آموزش معتبر نشد (${lag.confidence}).`);
  if (!(validation.expectancyToman !== null && validation.expectancyToman > 0)) reasons.push("امید ریاضی خالص در دادهٔ اعتبارسنجی مثبت نیست.");
  if (test.tradeCount < cfg.minTestTrades) reasons.push(`تعداد معاملات فرضی آزمون خارج از نمونه (${test.tradeCount}) کمتر از ${cfg.minTestTrades} است.`);
  if (!(test.expectancyLowerBoundToman !== null && test.expectancyLowerBoundToman > 0)) reasons.push("کران پایین امید ریاضی خالص در آزمون خارج از نمونه مثبت نیست.");
  if (finalParams.captureSource === "PRIOR" || finalParams.betaSource === "PRIOR") reasons.push("بخشی از پارامترها هنوز فرض اولیه است.");
  if (cfg.dataSource !== "REAL_LOGGED") reasons.push("داده ساختگی است؛ فعال‌سازی فقط با دادهٔ واقعی ثبت‌شده ممکن است.");
  return {
    provenance: "SIMULATION",
    dataSource: cfg.dataSource,
    split: { start, trainEnd, validationEnd: valEnd, end },
    lagTrain: lag,
    params: finalParams,
    captureUpdate: { from: base.captureCoefficient, to: upd.value, reason: upd.reason },
    train,
    validation,
    test,
    activation: { activate: reasons.length === 0, reasonsFa: reasons },
  };
}
