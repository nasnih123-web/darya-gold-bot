# ممیزی اصلاحی — فاز ۱ (1.1.0-dev)

> شاخهٔ پایه: `feature/latency-bot` @ `0a64be3` (پس از `git fetch`؛ CI آن سبز بود: run 51210104127 برای فاز ۱ و اجراهای بعدی تا 1.0.0-rc). شاخهٔ کاری: `fix/realtime-xau-fx-latency-demo-validation`.
> پیش از تغییر: `npm test` → **۴۹۲ آزمون، همه موفق** (۲۱ فایل). تاریخ: ۲۰۲۶-۱۲-۲۳.
> برچسب‌ها: **درست** = کد و مستند با هم و با مأموریت جدید سازگارند؛ **ناقص** = جهت درست ولی ناکافی؛ **غلط** = رفتار یا ادعا با مأموریت جدید/واقعیت مغایر است.

## ۱. دوازده مشکل شناخته‌شده (§۲ دستور اصلاحی)

| # | مشکل | وضعیت پیش از 1.1 | محل دقیق (فایل → تابع) | اقدام 1.1 | وضعیت پس از 1.1 |
|---|---|---|---|---|---|
| 1 | منبع اونس ~۳۰ ثانیه‌ای | **درست مستند، ولی ناکافی برای هدف** | `src/core/market-data/ounce.ts` → `GOLD_API_SOURCE`, `OunceFetcher.run` (حداقل فاصلهٔ درخواست ۱۵ ث) | اندازه‌گیری واقعی: تغییر قیمت دقیقاً هر ۳۰ ث (`REALTIME_SOURCE_BENCHMARK.md`). موتور چندمنبعی WebSocket (`src/core/market-data/providers/*`) با دروازهٔ کیفیت اندازه‌گیری‌شده؛ منبع ۳۰ ثانیه‌ای فقط «پشتیبان برچسب‌دار» و **هرگز واجد معاملهٔ خودکار** (`live.ts` → `liveAnalysis`، `feed === null`). | **باز (محدودیت مستند):** منبع سریع تأییدشده نداریم؛ goldprice/Tiingo کلید مالک لازم دارند. |
| 2 | `ANALYSIS_CACHE_MS = 60_000` | **غلط** | `src/extension/background/handler.ts` → `createHandler` / `GET_ANALYSIS` (کش کل تحلیل، با کلید حساب) | کش تصمیم حذف شد؛ فقط **کالیبراسیون تأخیر** (bootstrap) حداکثر ۵ دقیقه و تا ۵۰ ردیف جدید بازاستفاده می‌شود و زمانش (`lag.calibratedAtUtcMs`) گزارش می‌شود. تصمیم در هر درخواست از تازه‌ترین ردیف‌ها ساخته می‌شود. آزمون: `signal-tracker.test.ts` («a mazaneh row added 1 s later …»). | **حل شد** |
| 3 | تازه‌سازی تحلیل در بازهٔ ۳۰ ثانیه | **غلط** | `src/extension/content/app.ts` → `tick()` (`now - lastAnalysisAt >= 30_000` → `refreshAnalysis`) | حذف شد. ارزیابی **رویدادمحور**: انتشار جدید اونس (`pullOunce` → `tracker.onXau`)، تغییر مؤثر مظنه (`recordSample` → `tracker.onDarya`)، تغییر FX (`tracker.onFx`) → `requestEvaluation()` (یکی در جریان، یکی در صف). فقط نمودار (نمایشی) ۳۰ ثانیه‌ای مانده است. | **حل شد** |
| 4 | `freshEntryGate()` با سیگنال قدیمی | **غلط** | `app.ts` → `freshEntryGate` (پیش‌تر `currentSignal()` از `this.analysis` تا ~۹۰ ث کهنه) و `currentSignal()` | `freshEntryGate` اکنون async است: صفحه را دوباره می‌خواند، اونس تازه می‌گیرد، **دوباره ارزیابی می‌کند** و فقط سیگنالی را می‌پذیرد که همین ارزیابی (پس از لحظهٔ شروع) اعمال کرده باشد (`SignalTracker.freshForAction`). `currentSignal()` دیگر از `this.analysis` سیگنال نمی‌سازد. `DomPageActuator.requestEntry` منتظر دروازهٔ تازه می‌ماند. آزمون: `dom.test.ts` («1.1: no stale analysis path»). | **حل شد** |
| 5 | `allowNoFxModel = true` | **غلط** | `src/core/strategy/signal.ts` → `DEFAULT_SIGNAL_CONFIG` | پیش‌فرض `false`. حتی با فعال‌سازی، سیگنال مدل بدون ارز `autoTradeEligible = false` و دروازهٔ G9 آن را رد می‌کند (`gate.ts` → `checks`). شبیه‌سازی پژوهشی پیکربندی صریح `RESEARCH_SIM_SIGNAL_CONFIG` دارد. | **حل شد** |
| 6 | نبود منبع معتبر USD/IRR | **ناقص** (فقط هشدار) | `src/core/fair-value/model.ts` → `computeFairValue` (`LINEAR_BETA_NO_FX`) | لایهٔ FX تایپ‌شده (`src/core/market-data/fx/*`): نوع نرخ (رسمی/نیما/آزاد نقدی/فردایی/صرافی ملی/USDT) هرگز یکسان فرض نمی‌شود؛ هم‌ترازی زمانی با XAU؛ FX کهنه ⇒ نامعتبر. پارسر نوسان (کلید در query ⇒ خاموش) و WS عمومی والکس (تتر، خاموش). | **باز (محدودیت مستند):** منبع معتبر دلار عملیاتی نیست ⇒ هیچ سیگنال خودکاری صادر نمی‌شود. |
| 7 | مدل آماری روی دادهٔ واقعی آزموده نشده | **درست مستند** | `src/core/latency/lag.ts` → `estimateLag` (فقط روی `synthetic-market.ts` FIXTURE) | تغییری در روش‌ها در این فازها نیست (فاز ۶ دستور). خروجی کالیبراسیون اکنون زمان‌دار است. | **باز** (نیازمند دیتاست واقعی فاز ۵). |
| 8 | شبیه‌سازی معاملهٔ مثبت قابل‌قبول نشان نداده | **درست مستند** | `src/core/simulation/sim.ts` → `walkForward` / `activation` | بدون تغییر منطقی؛ هزینه‌های عدم‌قطعیت سخت‌گیرانه‌تر شدند (زمان و منبع). | **باز** (فاز ۷). |
| 9 | ادعای «کد کلیک وجود ندارد» در حالی‌که `DomPageActuator` در `app.ts` وصل است | **غلط در گزارش‌های قدیمی؛ README 1.0.0-rc درست ولی ناقص** | `docs/reports/PHASE_2_DATA.md` (خط ۴)، `PHASE_5_RISK.md` (خط ۴)، `PHASE_6_STATE_MACHINE.md` (خط ۴ و ۱۶)؛ `README.md` (تیک «اعلام مالک» را شرط کافی نشان می‌داد)؛ کد: `src/extension/content/app.ts` → `constructor` (`new DomPageActuator`) | README بازنویسی شد: actuator وجود دارد و وصل است، اما کلیک عملیاتی **در سطح ساخت قفل است**. به گزارش‌های فاز ۲/۵/۶ بند «اصلاحیه» افزوده شد (متن تاریخی حفظ شد). | **حل شد** |
| 10 | DOM واقعی کالیبره نشده | **درست مستند** | `src/extension/content/hints.ts` → `READ_HINTS`, `findReadCandidate`; `page-reader.ts` | بدون تغییر (فاز ۵/۸). | **باز** — نیازمند جلسهٔ ثبت روی صفحهٔ واقعی. |
| 11 | وجه تضمین، ارزش خط و قیمت اجرایی تأییدنشده | **درست (fail-closed)** | `gate.ts` → G5 (`marginIsPerUnitConfirmed`، `lineValue`)؛ `src/core/accounting/costs.ts` → `roundTripCostLines`, تعارض ۱۱۵k/۳۹۱k | بدون تغییر در قواعد هزینه/اسپرد (§۸)؛ فرمول سیگنال §۷ کارمزد/لغزش/سایر را جدا دارد (پیش‌فرض ۰ چون روی صفحه تأیید نشده‌اند). تعارض ۱۱۵ هزار / ۳۹۱ هزار همچنان مستند است؛ فرمول ساختگی نوشته نشد. | **باز** (فاز ۸). |
| 12 | ردیف واقعی معاملات باز و دکمهٔ بستن آزموده نشده | **درست (fail-closed)** | `src/extension/content/open-trades.ts` → `resolveTradeClose`, `fingerprintTradeClose` | بدون تغییر. | **باز** (فاز ۸/۹). |

## ۲. ناسازگاری‌های دیگر کد و مستندات
| مورد | وضعیت | محل | اقدام |
|---|---|---|---|
| «USER_DECLARED» به‌عنوان مجوز | **غلط** نسبت به §۱۲ | `src/core/risk/profiles.ts` → `ownerPermissionDeclared`؛ `dom-actuator.ts` → `readiness()`؛ متن پنل `panel.ts` | قفل سطح ساخت: `src/core/execution/operational-lock.ts` (`evaluateLock`, `currentLockStatus`) + `scripts/build.mjs` (`__DG_PERMISSION_RECORD__`). بدون `permission/WRITTEN_PERMISSION.json` معتبر، `DomPageActuator.readiness()` غیرخالی است ⇒ فعال‌سازی و هر کلیک رد می‌شود. تیک پنل «لازم، نه کافی». ساخت E2E فقط روی نشانهٔ FIXTURE محلی باز می‌شود. |
| شناسهٔ سیگنال `${computedAt}-${direction}` | **ناقص** (یکتا نیست، نسخه/ورودی ندارد) | `app.ts` → `currentSignal` (قدیم) | `SignalTracker`: شناسهٔ یکتا، `SIGNAL_MODEL_VERSION`، ورودی‌های دقیق (زمان/قیمت XAU، مظنه، FX، زمان کالیبراسیون)، انقضا، لغو با دلیل فارسی. |
| بررسی زمان اجرا در برابر پنجرهٔ فرصت | **ناقص** (ضمنی، `2 × executionTimeMs`) | `signal.ts` → `evaluateSignal` | صریح: `executionLatencyMs` (حداکثر پیکربندی و اندازه‌گیری) و `remainingOpportunityWindowMs` در خروجی؛ `INSUFFICIENT_TIME` / `WINDOW_PASSED`؛ جریمهٔ زمانی در فرمول §۷. |
| ترکیب چند منبع اونس در تحلیل | ریسک جدید با چندمنبعی | `handler.ts` → `GET_ANALYSIS` | تحلیل فقط ردیف‌های منبعِ جدیدترین ردیف را می‌خواند. |
| CI روی شاخه‌های `fix/**` اجرا نمی‌شد | **ناقص** | `.github/workflows/ci.yml` | `fix/**` به trigger افزوده شد. |

## ۳. آنچه درست بود و حفظ شد
TypeScript strict، MV3، Chrome/Edge، IndexedDB (سند اجرا، معاملات، تاریخچه)، `chrome.storage.local` (کالیبراسیون)، service worker، هستهٔ مستقل از DOM (آزمون `sim.test.ts` → «analysis core is browser-independent»)، پنل RTL فارسی، گارد دقیق URL و نشانهٔ دموی سایت، تأیید بازشدن فقط با افزایش مسدود و بسته‌شدن فقط با مسدود = ۰، فهرست ممنوع (بستن پرتفو و…)، یک کلیک در هر درخواست، fail-closed در خطای ذخیره‌سازی. هیچ فاز قبلی حذف نشد.

## ۴. آزمون‌ها
- پیش از 1.1: ۴۹۲ (۲۱ فایل). پس از فازهای ۱–۴: **۵۸۱ آزمون در ۲۶ فایل، همه موفق** (vitest محلی؛ CI همان را اجرا می‌کند). فایل‌های آزمون جدید: `operational-lock.test.ts`، `signal-tracker.test.ts`، `providers.test.ts`، `fx.test.ts`، `feeds.test.ts`؛ آزمون‌های افزوده در `dom-actuator.test.ts`، `strategy.test.ts`، `gate.test.ts`، `dom.test.ts`، `safety.test.ts`.
- همهٔ سرورها/قیمت‌های آزمون **FIXTURE** هستند و اثبات بازار واقعی نیستند.

## ۵. جدول صداقت (per-feature) — فاز ۱
| قابلیت | پیاده‌سازی | تست واحد | تست یکپارچه | Chromium واقعی | Edge واقعی | صفحهٔ واقعی دریاگلد | حساب دمو |
|---|---|---|---|---|---|---|---|
| قفل سطح ساخت کلیک عملیاتی | بله | بله | بله (jsdom: actuator + bundle) | E2E موجود (FIXTURE) در CI | اختیاری CI (FIXTURE) | خیر | خیر |
| `allowNoFxModel=false` + `autoTradeEligible` | بله | بله | بله (gate) | — | — | خیر | خیر |
| حذف مسیر تحلیل کهنه / SignalTracker | بله | بله | بله (handler + ContentApp jsdom) | خیر (E2E از منبع سیگنال FIXTURE استفاده می‌کند) | خیر | خیر | خیر |
| ExecutionLatency در برابر RemainingOpportunityWindow | بله | بله | خیر | — | — | خیر | خیر |
| اصلاح README/گزارش‌ها | بله | — | — | — | — | — | — |

یادداشت: «Chromium/Edge واقعی» یعنی Playwright روی صفحهٔ FIXTURE محلی در CI؛ هیچ آزمونی روی سایت واقعی یا حساب دموی واقعی انجام نشده است. موفقیت CI موفقیت معاملهٔ دمو نیست.
