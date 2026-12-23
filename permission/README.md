# ثبت مجوز کتبی (قفل سطح ساخت) — Written-permission record (build-level lock)

از نسخهٔ 1.1.0-dev، **کلیک عملیاتی در هر ساختی قفل است** مگر آن‌که ساخت از مخزنی تولید شده باشد که فایل
`permission/WRITTEN_PERMISSION.json` معتبر دارد. تیک «اعلام مالک» در پنل یا عبارت `USER_DECLARED` **سند مجوز نیست**
و به‌تنهایی هیچ کلیکی را فعال نمی‌کند. (کد: `src/core/execution/operational-lock.ts`، ساخت: `scripts/build.mjs`.)

## چه کسی و چگونه
فقط **مالک** و فقط پس از دریافت **اجازهٔ کتبی پشتیبانی دریاگلد** برای اتوماسیون در بازار دموی مظنه:

1. سند (ایمیل/نامه/تیکت) را نزد خود نگه دارید. **خود سند را در مخزن قرار ندهید.**
2. هش SHA-256 نسخهٔ خود را حساب کنید (مثلاً `sha256sum permission-letter.pdf` یا `Get-FileHash -Algorithm SHA256`).
3. فایل `permission/WRITTEN_PERMISSION.json` را با این ساختار بسازید (مقادیر نمونه را جایگزین کنید):

```json
{
  "schema": "dg-written-permission/1",
  "issuer": "DaryaGold support",
  "issuedOn": "YYYY-MM-DD",
  "reference": "شمارهٔ تیکت یا نامه",
  "scope": { "url": "https://daryagold.com/market/demo/mazaneh", "demoOnly": true, "automatedClicks": true },
  "documentSha256": "<64 hex>",
  "recordedBy": "nasnih123-web",
  "recordedOn": "YYYY-MM-DD",
  "validUntil": null
}
```

4. کامیت کنید و دوباره بسازید (`npm run build` / `npm run package`). بدون ساخت دوباره، بستهٔ قبلی قفل می‌ماند.

## چه چیزی را باز نمی‌کند
رکورد معتبر **شرط لازم** است، نه کافی: آدرس دقیق، نشانهٔ دموی خود سایت، فعال‌سازی صریح، دروازهٔ ۱۰ شرطی که درست پیش از
کلیک دوباره ارزیابی می‌شود، دکمهٔ بستن کالیبره‌شده، و (از 1.1) سیگنال تازه با نرخ ارز معتبر همچنان لازم‌اند.
موفقیت آزمون فنی به معنی مجازبودن استفاده از ربات نیست. داده‌های شخصی، رمز، کوکی یا متن سند را اینجا ننویسید.

## ساخت E2E
`scripts/build-e2e.mjs` (هرگز بسته‌بندی نمی‌شود) قفل را فقط روی صفحهٔ FIXTURE محلی که
`<meta name="dg-e2e-fixture" content="LOCAL-FIXTURE-NOT-DARYAGOLD">` دارد باز می‌کند؛ سایت واقعی این نشانه را ندارد.
