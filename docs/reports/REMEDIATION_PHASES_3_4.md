# فازهای ۳ و ۴ — موتور دادهٔ لحظه‌ای، نرخ ارز، ارزش منصفانه و فرمول سیگنال (1.1.0-dev)

> همهٔ سرورهای WebSocket، قیمت‌ها و نرخ‌های آزمون‌ها **FIXTURE** محلی‌اند. هیچ منبع کلیددار با دادهٔ واقعی وصل نشده است (کلید ندارد). نتایج آزمون اثبات بازار واقعی نیست.

## ۱. فاز ۳ — موتور دادهٔ لحظه‌ای (`src/core/market-data/providers/`)
| فایل | محتوا |
|---|---|
| `provider-interface.ts` | `MarketDataProvider`، `PriceEvent` با همهٔ فیلدهای §۳.۴: `sourceId, symbol, price, bid, ask, sourceTimestampUtcMs, publishedAtUtcMs, receivedAtUtcMs, receivedMonotonicMs, sequence, isStale, connectionState, sourceQuality` + `flags`. نبود زمان منبع/انتشار پرچم می‌خورد (`SOURCE_TIMESTAMP_MISSING`، `PUBLISH_TIMESTAMP_MISSING`)؛ زمان دریافت هرگز جایگزین نمی‌شود. |
| `ws-provider.ts` | مدیریت اتصال مشترک: **یک اتصال** برای هر منبع (start تکراری اتصال دوم نمی‌سازد)، reconnect با **exponential backoff + jitter** (پایه ۱ ث، سقف ۶۰ ث، بازنشانی پس از جلسهٔ سالم)، کدهای پایانی (۴۴۰۱/۴۴۰۳/۴۴۲۹ و خطاهای auth/plan/quota) **هرگز خودکار تکرار نمی‌شوند**، watchdog ضربان (بدون فریم ⇒ قطع و اتصال مجدد)، ping برنامه، **یک snapshot REST پس از هر اتصال** (کلید در هدر؛ هرگز polling)، اعتبارسنجی هر quote. |
| `source-health.ts` | `EventValidator`: تکراری، خارج از ترتیب، زمان آینده، پرش ساعت (Δwall در برابر Δmonotonic)، کهنه (`receive − publish > 5 s` یا پرچم ارائه‌دهنده). `SourceHealth`: تعداد رویداد، فاصلهٔ انتشار **قیمت‌های متفاوت** (mean/median/p95/p99)، فاصلهٔ دریافت، تأخیر دریافت − انتشار، درصد تکراری/ناقص/کهنه، درصد زمان اتصال سالم، زمان آخرین پیام؛ داوری کیفیت فقط روی دادهٔ اندازه‌گیری‌شده (`UNVERIFIED` تا ۳۰ تغییر). |
| `goldprice-provider.ts` | پروتکل مستند goldprice.dev (auth در اولین فریم، subscribe پس از welcome، tick/state/heartbeat/error). `computed_at` ⇒ `publishedAtUtcMs`؛ `source_timestamp` در WS نیست ⇒ null + پرچم. بدون bid/ask برای XAU. |
| `secondary-provider.ts` | Tiingo FX (`xauusd`، thresholdLevel 4): bid/mid/ask واقعی، زمان quote. |
| `provider-manager.ts` | انتخاب منبع اصلی از سلامت اندازه‌گیری‌شده؛ برچسب «زنده» و اجازهٔ سیگنال فقط اگر منبع LIVE، کیفیت OK، آخرین رویداد بر اساس **زمان انتشار** ≤ ۵ ث و غیرکهنه، و اختلاف دو منبع (اگر هر دو زنده‌اند) در حد مجاز باشد. هنگام قطع/بسته‌بودن/کهنگی: بدون برچسب زنده، بدون سیگنال؛ آخرین قیمت فقط با عمرش. |
| `source-comparison.ts` | مقایسه فقط وقتی زمان انتشار دو رویداد نزدیک باشد؛ divergence (USD و bps) و آمار غلتان. |
| `mt5-reference-provider.ts` | **ساخته نشد** — مسیر عمومی مجاز یافت نشد (`REALTIME_SOURCE_BENCHMARK.md` §۳.۲). |

### توقف service worker در MV3 (رویکرد مستند)
WebSocket در خود service worker است (نه offscreen document؛ دلیل‌های مجاز offscreen شامل WebSocket نیست). Chrome ≥ 116 با هر پیام WebSocket تایمر بیکاری worker را بازنشانی می‌کند؛ provider هر ۲۰ ث ping می‌فرستد و goldprice در نبود tick هر ~۲۰ ث heartbeat می‌دهد. اگر worker با این حال متوقف شود، سوکت با آن می‌میرد؛ پیام بعدی صفحه (ضربان ۵ ث، یا پرسش محلی ۱ ثانیه‌ای هنگام زنده‌بودن منبع) worker را بالا می‌آورد و `FeedHub.ensure()` اتصال را دوباره (تک، با snapshot) برقرار می‌کند. فاصله به‌صورت «قطع/اتصال مجدد» دیده می‌شود، نه «زنده». آمار سلامت در حافظه است و پس از راه‌اندازی مجدد از صفر شروع می‌شود (پس دوباره «تأییدنشده»). **روی Chrome/Edge واقعی آزموده نشده است.**

### سیم‌کشی افزونه
- `src/extension/background/feeds.ts` (`FeedHub`): goldprice (اصلی)، Tiingo (دوم)، والکس USDT (اختیاری، خاموش). کلیدها در popup (`src/extension/popup/sources.ts`) و `chrome.storage.local`؛ تغییر کلید ⇒ restart همان منبع. فقط رویدادهای منبعِ انتخاب‌شده با `sourceId` خودش در IndexedDB ثبت می‌شوند؛ تحلیل همیشه یک منبع.
- `GET_FEEDS` (بدون کلید در پاسخ)، `GET_OUNCE` (منبع زندهٔ تأییدشده، وگرنه پشتیبان ۳۰ ثانیه‌ای برچسب‌دار)، `GET_ANALYSIS` (دروازهٔ فید + FX + خطای منبع).
- پنل: بخش «داده‌های اونس — منبع لحظه‌ای» (§۱۳ بخش ۱: قیمت، منبع، وضعیت اتصال، زمان انتشار، زمان دریافت، عمر، میانهٔ فاصلهٔ انتشار، تأخیر p95، منبع ثانویه) و «نرخ ارز» (§۱۳ بخش ۴: مقدار، نوع، منبع، زمان، عمر، اعتبار).

## ۲. فاز ۴ — نرخ ارز و هم‌زمان‌سازی (`src/core/market-data/fx/`)
- `fx-rate.ts`: `FxRate` با نماد و بازار، نوع نرخ (`OFFICIAL_CBI`، `NIMA_EXCHANGE_CENTER`، `FREE_MARKET_CASH`، `FREE_MARKET_FARDA`، `SARAFI_MELLI`، `USDT_EXCHANGE`)، سمت (خرید/فروش/میانه/آخرین معامله)، مقدار، واحد (ریال ⇒ تومان)، منبع، زمان انتشار، زمان دریافت؛ `validateFx` تازگی، کیفیت و وضعیت اعتبار (معتبر/کهنه/بدون زمان/زمان آینده/خارج از بازه/نوع مجاز نیست/نوع نامشخص). مدل فقط **یک نوع و یک سمت** می‌پذیرد که مالک انتخاب می‌کند؛ پیش‌فرض: هیچ ⇒ مدل بدون ارز.
- `fx-align.ts`: FX «تا لحظهٔ تصمیم» (منتشر **و** دریافت‌شده پیش از آن؛ بدون look-ahead)؛ FX کهنه در لحظهٔ تصمیم، فاصلهٔ زیاد با انتشار XAU، نبود FX در لحظهٔ لنگر یا ترکیب سری‌ها ⇒ **نامعتبر**؛ ضریب عدم‌قطعیت ≥ ۱ برای هم‌ترازی شل.
- `fx-sources.ts`: پارسر نوسان (HTTPS، کلید در query ⇒ پرچم و خاموش) و آداپتر WS عمومی والکس (USDT، نه دلار).

## ۳. مدل ارزش منصفانه (§۶) — `src/core/fair-value/model.ts` → `fairValueReport`
خروجی: `FairValue`، `ObservedDaryaPrice`، `Residual`، `ExpectedRemainingCorrection`، `PredictionUncertainty` (RMSE خارج از نمونه × ضریب هم‌ترازی FX)، `CaptureCoefficient`، β و منبع آن‌ها، زمان آخرین واکنش مظنه، وضعیت FX. ۲۰ خط/دلار و ۵۰٪ فقط **Prior** هستند (`PRIOR_PARAMS`، پرچم `priorOnly`). بدون FX معتبر: مدل بدون ارز با هشدار فارسی و `autoSignalAllowed = false`. آزمون: حرکت USD/IRR با اونس ثابت در مدل FX شکاف ایجاد می‌کند ولی در مدل بدون ارز دیده نمی‌شود (یعنی تغییر ارز با تأخیر اونس اشتباه گرفته نمی‌شود). اعتبارسنجی پیش‌بینی با قیمت آینده فقط پس از رسیدن زمان آن (فاز ۶/۷؛ اینجا فقط ورودی‌های پیش از لحظهٔ تصمیم استفاده می‌شوند).

## ۴. فرمول سیگنال (§۷) — `src/core/strategy/signal.ts` → `evaluateSignal`
```
ExpectedGross      = |Residual × CaptureCoefficient|
TotalCosts         = Spread(رفت‌وبرگشت، ۱۲ خط) + Commission + Slippage + OtherCosts   (سه مورد آخر پیش‌فرض ۰ — روی صفحه تأیید نشده)
UncertaintyPenalty = ModelError (k × RMSE) + TimingError (Gross × min(1, ExecutionLatency / RemainingOpportunityWindow)) + SourceError (β × |Δقیمت دو منبع|)
ExpectedNet        = ExpectedGross − TotalCosts − UncertaintyPenalty
EntryAllowed       = همهٔ شرط‌ها ∧ ExpectedNet > RequiredSafetyMargin
```
خروجی همیشه `breakdown` عددی و `explanationFa` (دلیل ورود یا همهٔ دلایل رد به فارسی) دارد. واجد اجرای خودکار فقط اگر: FX معتبر، پارامترها کالیبره، خطای منبع اندازه‌گیری‌شده و منبع اونس لحظه‌ای عملیاتی باشد. قواعد هزینه/اسپرد §۸ (`costs.ts`) و تعارض ۱۱۵ هزار / ۳۹۱ هزار بدون تغییر و مستند ماندند؛ فرمول ساختگی نوشته نشد.

## ۵. آزمون‌ها (FIXTURE)
`providers.test.ts` (۱۸): اتصال، auth در اولین فریم، کلید نه در URL، تکراری/نامرتب/آینده، پرچم کهنگی ارائه‌دهنده، قطع ⇒ reconnect با backoff و یک snapshot در هر اتصال و تنها یک اتصال، 4401 پایانی، timeout ضربان ⇒ reconnect، بسته‌بودن بازار، Tiingo، پرش ساعت، دروازهٔ کیفیت (منبع ۳۰ ثانیه‌ای DEGRADED؛ WS پرپیام با قیمت تکراری «سریع» نیست)، مقایسهٔ منابع، مدیر بدون برچسب زنده هنگام قطع.
`fx.test.ts` (۲۴): جداسازی انواع نرخ، خرید/فروش، ریال/تومان، کهنه/بدون زمان/آینده، هم‌ترازی بدون look-ahead، FX کهنه/نوع مختلط/نبود لنگر/قطع منبع، مدل FX در برابر بدون ارز، Prior، نوسان، والکس (پینگ Centrifugo).
`feeds.test.ts` (۵): FeedHub بدون کلید، ثبت با زمان انتشار، عدم افشای کلید، GET_FEEDS/GET_OUNCE/GET_ANALYSIS، متن پنل.
`strategy.test.ts` و `signal-tracker.test.ts`: فرمول §۷ عددی، هزینه‌ها، جریمهٔ زمانی، ExecutionLatency/RemainingOpportunityWindow.

## ۶. جدول صداقت (per-feature)
| قابلیت | پیاده‌سازی | تست واحد | تست یکپارچه | Chromium واقعی | Edge واقعی | صفحهٔ واقعی دریاگلد | حساب دمو |
|---|---|---|---|---|---|---|---|
| PriceEvent / اعتبارسنجی / سلامت | بله | بله | بله (FIXTURE WS) | خیر | خیر | خیر | خیر |
| اتصال تک، backoff، heartbeat، snapshot | بله | بله | بله (FIXTURE WS) | خیر | خیر | خیر | خیر |
| goldprice.dev با کلید واقعی | پروتکل بله | بله (FIXTURE) | خیر | خیر | خیر | خیر | خیر |
| Tiingo با کلید واقعی | پروتکل بله | بله (FIXTURE) | خیر | خیر | خیر | خیر | خیر |
| رفتار توقف service worker | مستند + مسیر بازیابی | خیر | خیر | خیر | خیر | خیر | خیر |
| FX تایپ‌شده و هم‌ترازی | بله | بله | بله (analysis) | — | — | خیر | خیر |
| منبع معتبر USD/IRR | **خیر** | — | — | — | — | — | — |
| fairValueReport (§۶) | بله | بله | بله (live analysis) | — | — | خیر | خیر |
| فرمول سیگنال §۷ با دلیل فارسی | بله | بله | بله | — | — | خیر | خیر |
| پنل بخش اونس و ارز | بله | بله (متن) | jsdom | خیر (E2E جدید نوشته نشد) | خیر | خیر | خیر |
| کلید در popup | بله | خیر (UI) | خیر | خیر | خیر | — | — |

## ۷. کارهای باز
- اندازه‌گیری واقعی goldprice.dev و Tiingo با کلید مالک روی شبکهٔ خود او (و تأیید پذیرش origin افزونه).
- انتخاب منبع USD/IRR معتبر و نوع نرخ مدل توسط مالک؛ بدون آن هیچ سیگنال خودکاری نیست.
- ذخیرهٔ پایدار FX در IndexedDB (اکنون حافظه‌ای، ۳ ساعت).
- آزمون E2E مرورگر واقعی برای بخش‌های جدید پنل و رفتار service worker.
- فازهای ۵ تا ۱۰ دستور (دیتاست واقعی، مدل روی دادهٔ واقعی، شبیه‌سازی، DOM واقعی، آزمون حساب دمو، بسته‌بندی).
