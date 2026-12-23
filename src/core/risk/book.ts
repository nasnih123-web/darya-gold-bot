/**
 * Risk book: persisted risk settings + daily ledger and the account/risk VIEW derived from the
 * page's numbers (spec §10, §11, panel section «وضعیت حساب»). Every change is persisted through
 * the DocStore (IndexedDB) before it takes effect.
 */
import type { DocStore } from "../execution/doc-store";
import { activeProfile, validateRiskSettings, type ProfileId, type RiskProfile, type RiskSettings, type TpSlOverride } from "./profiles";
import { dailyBlocks, recordDryRunEntry, remainingDailyLossToman, rollover, userReset, type DailyBlock, type DailyLedger } from "./daily";
import { checkTpSl, computeVolume, type SizingResult, type TpSlCheck } from "./sizing";

export interface AccountNumbers {
  readonly totalBalance: number | null;
  readonly portfolioValue: number | null;
  readonly blockedAmount: number | null;
  readonly margin: number | null;
}

export interface RiskView {
  readonly profile: RiskProfile;
  readonly settings: RiskSettings;
  readonly sizing: SizingResult;
  readonly tpsl: TpSlCheck;
  readonly daily: readonly DailyBlock[];
  readonly remainingDailyLossToman: number;
  readonly ledger: DailyLedger;
  /** TP/SL for the sized volume (toman), null if no volume. */
  readonly tpForVolume: number | null;
  readonly slForVolume: number | null;
  readonly costForVolume: number | null;
}

export class RiskBook {
  constructor(
    private readonly store: DocStore,
    private readonly now: () => number,
    private readonly log: (level: "info" | "warn" | "error", code: string, text: string) => void,
  ) {}

  get settings(): RiskSettings {
    return this.store.doc.settings;
  }
  get ledger(): DailyLedger {
    return this.store.doc.ledger;
  }

  /** Applies the clock to the ledger (trading-day rollover / clock anomaly) and persists if changed. */
  async tickClock(): Promise<void> {
    const l = this.ledger;
    const next = rollover(l, this.now(), this.settings.tradingDayTimeZone);
    const changed = next.tradingDay !== l.tradingDay || next.clockAnomaly !== l.clockAnomaly || next.timeZone !== l.timeZone;
    if (next.tradingDay !== l.tradingDay && l.tradingDay !== null) this.log("info", "DAY_ROLLOVER", `روز معاملاتی جدید (${next.tradingDay}، ${this.settings.tradingDayTimeZone}); شمارنده‌های روز قبل بایگانی شد.`);
    if (next.clockAnomaly && !l.clockAnomaly) this.log("error", "CLOCK_ANOMALY", "ساعت سیستم به عقب برگشته است؛ ورود جدید ممنوع و شمارنده‌ها بازنشانی نشد.");
    // lastSeen advances every tick; persist it at most once a minute to limit writes.
    const stale = (next.lastSeenUtcMs ?? 0) - (l.lastSeenUtcMs ?? 0) > 60_000;
    if (changed || stale) await this.store.update((d) => ({ ...d, ledger: next }));
  }

  async updateSettings(patch: Partial<RiskSettings>, why: string): Promise<{ ok: boolean; errors: string[] }> {
    const next: RiskSettings = { ...this.settings, ...patch };
    const errors = validateRiskSettings(next);
    if (errors.length) {
      this.log("warn", "SETTINGS_REJECTED", `تنظیمات رد شد (${why}): ${errors.join("، ")}`);
      return { ok: false, errors };
    }
    const ok = await this.store.update((d) => ({ ...d, settings: next }));
    if (ok) this.log("info", "SETTINGS", `تنظیمات ریسک ذخیره شد: ${why}`);
    return { ok, errors: ok ? [] : ["STORAGE"] };
  }

  setProfile(id: ProfileId) {
    return this.updateSettings({ profileId: id }, `پروفایل ${id}`);
  }

  /** Explicit, independent acknowledgement for the CURRENT profile values and cost. */
  acknowledgeTpSlOverride(costLines: number) {
    const p = activeProfile(this.settings);
    const ov: TpSlOverride = { profileId: p.id, takeProfitToman: p.takeProfitToman, stopLossToman: p.stopLossToman, costLinesAtAck: costLines, acknowledgedAtUtcMs: this.now() };
    return this.updateSettings({ tpSlOverride: ov }, "تأیید آگاهانهٔ حد سود/ضرر ناسازگار با هزینه");
  }
  clearTpSlOverride() {
    return this.updateSettings({ tpSlOverride: null }, "لغو تأیید حد سود/ضرر");
  }

  /** Explicit user reset of today's counters; history kept. */
  async dailyReset(): Promise<boolean> {
    const prev = this.ledger;
    const ok = await this.store.update((d) => ({ ...d, ledger: userReset(d.ledger, this.now()) }));
    if (ok) this.log("warn", "DAILY_RESET", `شمارندهٔ روزانه با دستور کاربر بازنشانی شد (اجرای دمو ${prev.demoExecutions}، اجرای خشک ${prev.dryRunEntries}، سود/زیان واقعی ${Math.round(prev.realizedActualPnlToman)}). تاریخچه حذف نشد.`);
    return ok;
  }

  recordDryRun(): Promise<boolean> {
    return this.store.update((d) => ({ ...d, ledger: recordDryRunEntry(d.ledger) }));
  }

  view(acc: AccountNumbers, costLines: number, tomanPerLinePerVolume: number): RiskView {
    const s = this.settings;
    const p = activeProfile(s);
    const remaining = remainingDailyLossToman(this.ledger, s);
    const sizing = computeVolume({ portfolioValue: acc.portfolioValue, blockedAmount: acc.blockedAmount, marginPerVolume: acc.margin, remainingDailyLossToman: remaining, profile: p, settings: s });
    const tpsl = checkTpSl(p, costLines, tomanPerLinePerVolume, s.tpSlOverride);
    const v = sizing.volume;
    return {
      profile: p,
      settings: s,
      sizing,
      tpsl,
      daily: dailyBlocks(this.ledger, s, this.now()),
      remainingDailyLossToman: remaining,
      ledger: this.ledger,
      tpForVolume: v === null ? null : p.takeProfitToman * v,
      slForVolume: v === null ? null : p.stopLossToman * v,
      costForVolume: v === null ? null : costLines * tomanPerLinePerVolume * v,
    };
  }
}
