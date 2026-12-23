/**
 * End-to-end latency of one copied action (1.3.0-dev): leader detect → relay → follower click →
 * follower confirmation by the blocked amount. All stamps are hi-res wall ms on the SAME PC.
 *
 * Honest scope: this measures the copier's own chain. It does NOT include the time the owner's click
 * took to reach DaryaGold and come back as a row on the leader page (that happens before "detect"),
 * nor DaryaGold's matching on the follower side beyond the confirmation the page shows. Fills can differ
 * in price between the two accounts; nothing here makes them equal.
 */
import type { LatencyTiming } from "./protocol";

export interface LatencyRecord {
  readonly leaderEventId: string;
  readonly kind: "OPEN" | "CLOSE";
  readonly result: "CONFIRMED" | "FAILED" | "SKIPPED" | "HALTED";
  readonly timing: LatencyTiming;
  readonly label: "FIXTURE" | "DEMO";
}

export interface LatencyBreakdown {
  readonly detectToRelay: number | null;
  readonly relayHold: number | null;
  readonly relayToFollower: number | null;
  readonly followerPrepToClick: number | null;
  readonly detectToClick: number | null;
  readonly clickToConfirm: number | null;
  readonly detectToConfirm: number | null;
}

const d = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : Math.round((b - a) * 100) / 100);

export function breakdown(t: LatencyTiming): LatencyBreakdown {
  return {
    detectToRelay: d(t.leaderDetectMs, t.relayInMs),
    relayHold: d(t.relayInMs, t.relayOutMs),
    relayToFollower: d(t.relayOutMs, t.followerRecvMs),
    followerPrepToClick: d(t.followerRecvMs, t.followerClickMs),
    detectToClick: d(t.leaderDetectMs, t.followerClickMs),
    clickToConfirm: d(t.followerClickMs, t.followerConfirmMs),
    detectToConfirm: d(t.leaderDetectMs, t.followerConfirmMs),
  };
}

export interface Stat {
  readonly n: number;
  readonly median: number | null;
  readonly p95: number | null;
  readonly max: number | null;
}

export function stat(xs: readonly (number | null)[]): Stat {
  const v = xs.filter((x): x is number => x !== null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { n: 0, median: null, p95: null, max: null };
  const q = (p: number) => v[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)] as number;
  const m = Math.floor(v.length / 2);
  const median = v.length % 2 ? (v[m] as number) : ((v[m - 1] as number) + (v[m] as number)) / 2;
  return { n: v.length, median: Math.round(median * 100) / 100, p95: q(0.95), max: v[v.length - 1] as number };
}

export function summarize(recs: readonly LatencyRecord[]): Record<keyof LatencyBreakdown, Stat> {
  const ok = recs.filter((r) => r.result === "CONFIRMED").map((r) => breakdown(r.timing));
  const keys: (keyof LatencyBreakdown)[] = ["detectToRelay", "relayHold", "relayToFollower", "followerPrepToClick", "detectToClick", "clickToConfirm", "detectToConfirm"];
  return Object.fromEntries(keys.map((k) => [k, stat(ok.map((b) => b[k]))])) as Record<keyof LatencyBreakdown, Stat>;
}

export function isLatencyRecord(x: unknown): x is LatencyRecord {
  if (typeof x !== "object" || x === null) return false;
  const r = x as Record<string, unknown>;
  return typeof r["leaderEventId"] === "string" && (r["kind"] === "OPEN" || r["kind"] === "CLOSE") && typeof r["timing"] === "object" && (r["label"] === "FIXTURE" || r["label"] === "DEMO");
}
