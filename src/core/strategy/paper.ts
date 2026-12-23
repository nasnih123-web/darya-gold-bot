/**
 * Paper trading on LIVE data (1.2): a dry-run signal opens a paper position at the observed site price;
 * it is closed at the signal's horizon (or when the opposite signal appears) at the observed price. Each
 * trade logs PREDICTED net (the signal's ExpectedNet) against REALISED net (move − cost), so the model's
 * out-of-sample expectancy can be validated before anything is ever automated. Pure; storage is injected.
 *
 * Nothing here clicks. Automatic trading stays locked by the build-level permission record AND requires a
 * positive validated expectancy (`expectancy().validated`) — the latter is reported, never used to relax
 * any existing gate.
 */
import { rng } from "../latency/lag";

export interface PaperTrade {
  readonly id: string;
  readonly siteId: string;
  readonly direction: "BUY" | "SELL";
  readonly openedAtUtcMs: number;
  readonly entryPrice: number;
  readonly predictedNet: number;
  readonly cost: number;
  readonly plannedExitAtUtcMs: number;
  readonly units: string;
  readonly status: "OPEN" | "CLOSED";
  readonly closedAtUtcMs: number | null;
  readonly exitPrice: number | null;
  readonly realisedNet: number | null;
  readonly closeReason: "HORIZON" | "OPPOSITE_SIGNAL" | "NO_PRICE" | null;
  readonly provenance: "PAPER_LIVE_DATA";
}

export interface PaperDecision {
  readonly direction: "BUY" | "SELL" | null;
  readonly expectedNet: number | null;
  readonly cost: number | null;
  readonly horizonMs: number | null;
}

export function paperStep(open: PaperTrade | null, d: PaperDecision, price: number | null, siteId: string, units: string, nowUtcMs: number): { close: PaperTrade | null; open: PaperTrade | null } {
  let closed: PaperTrade | null = null;
  let cur = open;
  if (cur && price !== null) {
    const opposite = d.direction !== null && d.direction !== cur.direction;
    if (nowUtcMs >= cur.plannedExitAtUtcMs || opposite) {
      const move = (price - cur.entryPrice) * (cur.direction === "BUY" ? 1 : -1);
      closed = { ...cur, status: "CLOSED", closedAtUtcMs: nowUtcMs, exitPrice: price, realisedNet: move - cur.cost, closeReason: opposite ? "OPPOSITE_SIGNAL" : "HORIZON" };
      cur = null;
    }
  }
  let opened: PaperTrade | null = null;
  if (!cur && d.direction !== null && d.expectedNet !== null && d.cost !== null && d.horizonMs !== null && price !== null) {
    opened = {
      id: `paper:${siteId}:${nowUtcMs}`,
      siteId,
      direction: d.direction,
      openedAtUtcMs: nowUtcMs,
      entryPrice: price,
      predictedNet: d.expectedNet,
      cost: d.cost,
      plannedExitAtUtcMs: nowUtcMs + d.horizonMs,
      units,
      status: "OPEN",
      closedAtUtcMs: null,
      exitPrice: null,
      realisedNet: null,
      closeReason: null,
      provenance: "PAPER_LIVE_DATA",
    };
  }
  return { close: closed, open: opened };
}

export interface Expectancy {
  readonly n: number;
  readonly meanRealised: number | null;
  readonly ci90: readonly [number, number] | null;
  readonly meanPredicted: number | null;
  readonly hitRate: number | null;
  /** True only with ≥ minTrades closed trades and the 90 % lower bound of mean realised net > 0. */
  readonly validated: boolean;
  readonly reasonFa: string;
}

export function expectancy(trades: readonly PaperTrade[], minTrades = 30, seed = 99): Expectancy {
  const c = trades.filter((t) => t.status === "CLOSED" && t.realisedNet !== null);
  const v = c.map((t) => t.realisedNet as number);
  if (!v.length) return { n: 0, meanRealised: null, ci90: null, meanPredicted: null, hitRate: null, validated: false, reasonFa: "هنوز معاملهٔ کاغذی بسته‌شده‌ای نیست." };
  const mean = (a: readonly number[]) => a.reduce((x, y) => x + y, 0) / a.length;
  const r = rng(seed);
  const boots: number[] = [];
  for (let i = 0; i < 500; i++) {
    let s = 0;
    for (let j = 0; j < v.length; j++) s += v[Math.floor(r() * v.length)] as number;
    boots.push(s / v.length);
  }
  boots.sort((a, b) => a - b);
  const ci: [number, number] = [boots[24] as number, boots[474] as number];
  const validated = v.length >= minTrades && ci[0] > 0;
  return {
    n: v.length,
    meanRealised: mean(v),
    ci90: ci,
    meanPredicted: mean(c.map((t) => t.predictedNet)),
    hitRate: v.filter((x) => x > 0).length / v.length,
    validated,
    reasonFa: validated
      ? "انتظار سود خالص کاغذی خارج از نمونه مثبت است (کران پایین ۹۰٪ > ۰). این شرط لازم است، نه کافی؛ قفل مجوز کتبی همچنان برقرار است."
      : v.length < minTrades
        ? `فقط ${v.length} معاملهٔ کاغذی بسته شده؛ حداقل ${minTrades} لازم است.`
        : "کران پایین بازهٔ ۹۰٪ سود خالص کاغذی مثبت نیست؛ مزیت تأییدنشده — معاملهٔ خودکار مجاز نیست.",
  };
}
