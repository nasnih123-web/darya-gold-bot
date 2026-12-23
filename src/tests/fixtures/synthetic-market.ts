/**
 * FIXTURE — synthetic market generator for unit tests and the resolution experiment ONLY.
 * A hidden 1-second XAU random walk is published every `publishEveryS` seconds (like the free
 * ~30 s feed); Darya follows the hidden XAU with a true lag and a β (lines per $), rounded to
 * whole lines, observed only when it changes. Never shipped, never shown in the panel.
 */
import { rng } from "../../core/latency/lag";
import type { SeriesPoint } from "../../core/market-data/align";

export interface SynthOptions {
  readonly seconds: number;
  readonly trueLagS: number;
  readonly beta: number; // lines per USD
  readonly publishEveryS: number;
  readonly deliveryDelayS: number;
  readonly volPerS: number; // USD per sqrt(second)
  readonly noiseLines: number; // idiosyncratic Darya noise (lines, SD)
  readonly seed: number;
  readonly related?: boolean; // false → Darya independent of XAU
  readonly t0?: number;
}

export function synthMarket(o: SynthOptions): { xau: SeriesPoint[]; darya: SeriesPoint[] } {
  const r = rng(o.seed);
  const gauss = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const t0 = o.t0 ?? Date.UTC(2026, 11, 1, 6, 0, 0);
  const hidden: number[] = [2600];
  for (let s = 1; s <= o.seconds + o.trueLagS; s++) hidden.push((hidden[s - 1] as number) + o.volPerS * gauss());
  const other: number[] = [2600];
  for (let s = 1; s <= o.seconds + o.trueLagS; s++) other.push((other[s - 1] as number) + o.volPerS * gauss());
  const xau: SeriesPoint[] = [];
  for (let s = 0; s <= o.seconds; s += o.publishEveryS) {
    const v = Math.round((hidden[s] as number) * 100) / 100;
    xau.push({ t: t0 + s * 1000, known: t0 + (s + o.deliveryDelayS) * 1000, v });
  }
  const darya: SeriesPoint[] = [];
  let noise = 0;
  for (let s = 0; s <= o.seconds; s++) {
    noise = 0.9 * noise + o.noiseLines * 0.3 * gauss();
    const src = o.related === false ? other : hidden;
    const k = Math.max(0, s - o.trueLagS);
    const v = Math.round(52000 + o.beta * ((src[k] as number) - 2600) + noise);
    const last = darya[darya.length - 1];
    if (!last || last.v !== v) darya.push({ t: t0 + s * 1000, known: t0 + s * 1000, v });
  }
  return { xau, darya };
}
