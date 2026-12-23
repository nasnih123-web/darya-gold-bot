/**
 * Execution document persistence (spec §11, §13, §17). The document — machine state, daily
 * ledger and risk settings — lives in IndexedDB in the EXTENSION origin (service worker), so a
 * page refresh, a closed browser or a stopped service worker loses nothing. The content script
 * reaches it only through messages (MessageExecRepo).
 *
 * Writes are compare-and-swap on `rev`: a writer holding a stale document (e.g. a second tab on
 * the demo page) is refused and must halt; it can never silently overwrite the other's state.
 */
import type { RiskSettings } from "../core/risk/profiles";
import { DEFAULT_RISK_SETTINGS, isRiskSettings, upgradeRiskSettings } from "../core/risk/profiles";
import type { DailyLedger } from "../core/risk/daily";
import { EMPTY_LEDGER, isDailyLedger } from "../core/risk/daily";
import type { MachineDoc } from "../core/execution/doc";
import { INITIAL_MACHINE, isMachineDoc } from "../core/execution/doc";
import type { CasResult, HistoryDb } from "./history-db";
import type { Request, Response } from "../extension/messages";
import type { TradeRecord } from "../core/execution/trade-record";

export const EXEC_KEY = "exec.v1";
export const EXEC_SCHEMA = 1;

export interface ExecDoc {
  readonly schema: number;
  readonly rev: number;
  readonly savedAtUtcMs: number;
  readonly settings: RiskSettings;
  readonly ledger: DailyLedger;
  readonly machine: MachineDoc;
}

export const initialExecDoc = (): ExecDoc => ({ schema: EXEC_SCHEMA, rev: 0, savedAtUtcMs: 0, settings: DEFAULT_RISK_SETTINGS, ledger: EMPTY_LEDGER, machine: INITIAL_MACHINE });

export function isExecDoc(x: unknown): x is ExecDoc {
  if (typeof x !== "object" || x === null) return false;
  const d = x as Record<string, unknown>;
  return d["schema"] === EXEC_SCHEMA && typeof d["rev"] === "number" && Number.isInteger(d["rev"]) && isRiskSettings(d["settings"]) && isDailyLedger(d["ledger"]) && isMachineDoc(d["machine"]);
}

/** Load-time upgrade: a 0.5/0.6 document gets the 1.0 settings keys with their safe defaults (settings and history are kept). */
export function upgradeExecDoc(x: unknown): ExecDoc | null {
  if (typeof x !== "object" || x === null) return null;
  const d = x as Record<string, unknown>;
  const up = { ...d, settings: upgradeRiskSettings(d["settings"]) };
  return isExecDoc(up) ? up : null;
}

export interface ExecRepo {
  load(): Promise<ExecDoc | null>;
  /** CAS save: doc.rev must be stored rev + 1. */
  save(doc: ExecDoc): Promise<CasResult>;
  putTrade(t: TradeRecord): Promise<void>;
  listTrades(): Promise<TradeRecord[]>;
}

/** In-memory repo. Sharing one `MemoryExecStore` between repos simulates a restart. */
export class MemoryExecStore {
  doc: { rev: number; json: string } | null = null;
  trades = new Map<string, string>();
  failWrites = false;
}

export class MemoryExecRepo implements ExecRepo {
  constructor(readonly store: MemoryExecStore = new MemoryExecStore()) {}
  async load(): Promise<ExecDoc | null> {
    if (!this.store.doc) return null;
    return upgradeExecDoc(JSON.parse(this.store.doc.json) as unknown);
  }
  async save(doc: ExecDoc): Promise<CasResult> {
    if (this.store.failWrites) throw new Error("storage write failed");
    const stored = this.store.doc ? this.store.doc.rev : null;
    if ((stored === null && doc.rev !== 1) || (stored !== null && stored !== doc.rev - 1)) return { ok: false, storedRev: stored, reason: "REVISION_CONFLICT" };
    this.store.doc = { rev: doc.rev, json: JSON.stringify(doc) };
    return { ok: true, rev: doc.rev };
  }
  async putTrade(t: TradeRecord): Promise<void> {
    if (this.store.failWrites) throw new Error("storage write failed");
    this.store.trades.set(t.id, JSON.stringify(t));
  }
  async listTrades(): Promise<TradeRecord[]> {
    return [...this.store.trades.values()].map((s) => JSON.parse(s) as TradeRecord).sort((a, b) => a.createdAtUtcMs - b.createdAtUtcMs);
  }
}

/** Service-worker side: IndexedDB. */
export class IdbExecRepo implements ExecRepo {
  constructor(private readonly db: () => Promise<HistoryDb>) {}
  async load(): Promise<ExecDoc | null> {
    return upgradeExecDoc(await (await this.db()).execGet<unknown>(EXEC_KEY));
  }
  async save(doc: ExecDoc): Promise<CasResult> {
    if (!isExecDoc(doc)) throw new Error("invalid exec document");
    return (await this.db()).execCas(EXEC_KEY, doc.rev, doc);
  }
  async putTrade(t: TradeRecord): Promise<void> {
    await (await this.db()).tradePut(t);
  }
  async listTrades(): Promise<TradeRecord[]> {
    return (await this.db()).all<TradeRecord>("trades");
  }
}

/** Content-script side: every call is a message to the service worker. Failures throw (⇒ STORAGE_ERROR). */
export class MessageExecRepo implements ExecRepo {
  constructor(private readonly send: (r: Request) => Promise<Response>) {}
  private async call(r: Request): Promise<Response> {
    const res = await this.send(r);
    if (!res || res.ok !== true) throw new Error(`exec storage: ${res && "error" in res ? res.error : "no response"}`);
    return res;
  }
  async load(): Promise<ExecDoc | null> {
    const r = await this.call({ type: "EXEC_LOAD" });
    return "exec" in r ? upgradeExecDoc(r.exec) : null;
  }
  async save(doc: ExecDoc): Promise<CasResult> {
    const r = await this.call({ type: "EXEC_SAVE", doc });
    if (!("cas" in r)) throw new Error("exec storage: no CAS result");
    return r.cas;
  }
  async putTrade(t: TradeRecord): Promise<void> {
    await this.call({ type: "TRADE_PUT", trade: t });
  }
  async listTrades(): Promise<TradeRecord[]> {
    const r = await this.call({ type: "TRADES_LIST" });
    return "trades" in r ? [...r.trades] : [];
  }
}
