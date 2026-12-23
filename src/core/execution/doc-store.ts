/**
 * Single writer of the persisted execution document. Every change goes through `update`, which
 * (1) builds the next document with rev + 1, (2) writes it with compare-and-swap and (3) only then
 * makes it the in-memory document. Writes are serialized. A failed or refused write leaves the
 * in-memory document at the last PERSISTED value and sets `storageError` (spec §21: storage error
 * ⇒ no new entry). Callers must persist BEFORE any side effect (write-ahead).
 */
import type { ExecDoc, ExecRepo } from "../../storage/exec-repo";
import { initialExecDoc } from "../../storage/exec-repo";
import type { BotState } from "./state";

export interface LegacyBotState {
  readonly state: BotState;
  readonly emergencyStop: boolean;
}

export class DocStore {
  private current: ExecDoc = initialExecDoc();
  private chain: Promise<unknown> = Promise.resolve();
  storageError: string | null = null;
  loaded = false;

  constructor(
    readonly repo: ExecRepo,
    private readonly now: () => number,
  ) {}

  get doc(): ExecDoc {
    return this.current;
  }

  /** Loads the stored document; if none exists, imports the pre-0.5 chrome.storage bot state (upgrade without losing it). */
  async load(legacy: LegacyBotState | null): Promise<{ doc: ExecDoc; fromLegacy: boolean; fresh: boolean }> {
    try {
      const d = await this.repo.load();
      this.loaded = true;
      if (d) {
        this.current = d;
        return { doc: d, fromLegacy: false, fresh: false };
      }
      const base = initialExecDoc();
      this.current = legacy ? { ...base, machine: { ...base.machine, state: legacy.state, emergencyStop: legacy.emergencyStop } } : base;
      return { doc: this.current, fromLegacy: legacy !== null, fresh: true };
    } catch (e) {
      this.storageError = e instanceof Error ? e.message : String(e);
      return { doc: this.current, fromLegacy: false, fresh: true };
    }
  }

  /** Persists fn(doc). Resolves true only when the new document is durably stored. */
  update(fn: (d: ExecDoc) => ExecDoc): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const next0 = fn(this.current);
      if (next0 === this.current) return true;
      const next: ExecDoc = { ...next0, rev: this.current.rev + 1, savedAtUtcMs: this.now() };
      try {
        const r = await this.repo.save(next);
        if (!r.ok) {
          this.storageError = `${r.reason} (stored rev ${r.storedRev ?? "none"}, mine ${this.current.rev}) — احتمالاً زبانهٔ دیگری همین صفحه را کنترل می‌کند`;
          return false;
        }
        this.current = next;
        return true;
      } catch (e) {
        this.storageError = e instanceof Error ? e.message : String(e);
        return false;
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }
}
