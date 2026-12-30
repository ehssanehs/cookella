# Cookella — راهنمای مدیر و عملیات

> **به‌روزرسانی (کامیت `2dc55c0` روی `orchestrator/run-3qj038s6`):** موانع تحویل که در این راهنما توصیف شده‌اند رفع شدند — `npm test` برابر ۷۱۸/۷۱۸، `npx tsc --noEmit` صفر خطا، `npm run build` هر دو مرحلهٔ PWA و `next build` را اجرا می‌کند، و اجرای دود برای `/en`، `/fa`، `/en/countries`، `/fa/categories`، `/en/search`، `/en/recipes/ghormeh-sabzi`، `/robots.txt` و `/sitemap.xml` کد ۲۰۰ برگرداند و صفحهٔ فارسی `<html lang="fa" dir="rtl">` دارد. هرجا در این راهنما نوشته شده شکافی باز است، همان یافته‌ای است که از آن زمان بسته شده؛ فهرست کامل و شکاف‌های باقی‌مانده در `00-qa-code-review.md` بخش «وضعیت رفع» آمده است.


راهنمای اجرایی برای اپراتور: مجوزها، تنظیمات زنده، CMS و SEO، کدهای تخفیف و
طرح‌ها، سهمیه‌های هوش مصنوعی، دادهٔ حسابرسی، آپلودها، پشتیبان‌گیری/بازیابی و
چک‌لیستی که امروز باید انجام شود.

همهٔ مسیرها نسبت به ریشهٔ مخزن نوشته شده‌اند. نسخهٔ بررسی‌شده: شاخهٔ
`orchestrator/run-3qj038s6` از `ehssanehs/cookella` (PR #1). ارجاع‌های الزامات
(`PRD §x`) به `docs/COOKELLA-PRODUCT-REQUIREMENTS.md` اشاره دارند.

---

## ۰. وضعیت فعلی (اول این را بخوانید)

- **تست‌ها:** ۷۱۵ تست، ۷۱۴ موفق، ۱ ناموفق (`public/icons/icon-192.png` در PR
  منتشرشده نیست).
- **`npx next build` شکست می‌خورد:** layout ریشه (`src/app/layout.tsx`) وجود ندارد.
  **`npx tsc --noEmit` هم ۲۷۰ خطا دارد.** تا رفع این‌ها، به راه‌اندازی تولیدی فکر
  نکنید.
- **`npm run build` برنامه را build نمی‌کند** — فقط دارایی‌های PWA را بازتولید می‌کند
  (`scripts/build-pwa.mjs`). `npm start` هم `src/index.ts` را اجرا می‌کند که هنوز
  همان ماژول اسکلت `greet()` است. `next.config` وجود ندارد.
- **هیچ صفحهٔ UI برای مدیر یا مدیر محتوا نیست.** هر قابلیت مدیریتی پایین‌تر یک
  فراخوانی مخزن/دامنه یا نوشتن مستقیم در SQLite است، جز مسیرهای مدیریت محتوا که در
  راهنمای ۰۹ آمده.
- **هیچ صفحهٔ `/[locale]` برای صفحهٔ اصلی نیست**، `src/app/sitemap.ts` و
  `src/app/robots.ts` هم وجود ندارند (فقط سازنده‌های XML/txt و ماژول اسمبل).
- **هیچ HTTP API برای** config، ماژول‌های صفحهٔ اصلی، SEO، مدیریت گردش‌کار، طرح‌ها،
  کدهای تخفیف، job و سهمیهٔ AI یا حسابرسی نیست.
- **هوش مصنوعی قطعی و آفلاین است** (`local-deterministic`) و ارائه‌دهندهٔ مدل بیرونی
  تنظیم نشده. **ویدیوهای تولیدشده با AI خارج از محدوده‌اند.**
- **۱۹۴ فایل `.npm/_cacache`** در PR کامیت شده است.

---

## ۱. نقش‌ها و مجوزها

کد: `src/server/domain/admin/permissions.ts`. ماتریس خالص و بدون کش.

| نقش | config | homepage | seo | workflow | audit |
| --- | --- | --- | --- | --- | --- |
| `super_admin` | خواندن/نوشتن | خواندن/نوشتن | خواندن/نوشتن | خواندن/نوشتن | خواندن |
| `content_admin` | خواندن/نوشتن | خواندن/نوشتن | خواندن/نوشتن | خواندن/نوشتن | خواندن |
| `editor` | — | خواندن/نوشتن | خواندن/نوشتن | خواندن/نوشتن | — |
| `moderator` | — | خواندن | — | خواندن/نوشتن | — |
| `translator` | — | خواندن | خواندن/نوشتن | خواندن | — |
| `support`، `creator_manager` | — | خواندن | خواندن | — | — |
| `user`، `creator`، نقش ناشناس | — | — | — | — | — |

- مجوزها: `config.read`، `config.write`، `homepage.read`، `homepage.write`،
  `seo.read`، `seo.write`، `workflow.read`، `workflow.write`، `audit.read`.
- هر مخزن مدیریتی پیش از دست‌زدن به پایگاه‌داده `assertAdminPermission(actor, permission)`
  را صدا می‌زند؛ actor به‌شکل `{ id, role }` است و id آن در `audit_log.actor_id`
  ثبت می‌شود.
- نقش ناشناس **هیچ** مجوزی ندارد. عوض‌کردن نقش هم یک
  `UPDATE users SET role = ? WHERE id = ?` مستقیم است.

حساب‌های seed (بند ۱۰): `admin@cookella.example` (super_admin)، `editor@…`،
`moderator@…`، `translator@…` (fa)، `demo@…` (user)، `chef@…` (creator).

---

## ۲. تنظیمات زنده

کد: `src/server/repositories/admin-config.repository.ts` روی جدول `config`
(مایگریشن 0006). **بدون کش:** نتیجهٔ `set()` برای `get()` بعدی در همان پردازش و برای
اتصال‌های دیگر، بدون ری‌استارت دیده می‌شود.

- ردیف: `key`، `value`، `value_type` (`string` | `number` | `boolean` | `json`)،
  `category`، `description`، `is_public`، `updated_by` و زمان‌ها.
- الگوی کلید `^[a-z][a-z0-9_.-]{0,99}$`؛ مقدار رشته‌ای حداکثر ۱۰۰٬۰۰۰ نویسه.
- `set(actor, { key, value, valueType?, category?, description?, isPublic? })` به
  `config.write` نیاز دارد، اعتبارسنجی می‌کند، در یک savepoint اجرا می‌شود و ردیف
  `audit_log` با وضعیت قبل و بعد می‌نویسد. **مقادیر غیرعمومی در نمای حسابرسی
  سانسور می‌شوند** (`redacted: true`).
- برای خواندن: `list({ category? })` و `get(key)` (به‌علاوهٔ
  `setJson(actor, key, value)` برای مقدارهای JSON).

کلیدهای seed:

| گروه | کلیدها |
| --- | --- |
| محدودیت دسترسی | `maintenance_mode`، `registration_enabled`، `submissions_enabled`، `guest_browsing_enabled`، `access_blocked_countries` (آرایهٔ JSON از کدهای ISO) |
| هوش مصنوعی | `ai_enabled`، `ai_free_daily_limit`، `ai_premium_daily_limit`، `ai_default_max_attempts`، `ai_assistant_enabled`، `ai_recipe_generation_enabled`، `ai_substitution_enabled`، `ai_meal_planning_enabled`، `ai_image_recognition_enabled` |
| سایت / i18n / پرداخت | `site_name`، `default_locale`، `hreflang_enabled`، `recipe_validation_enabled`، `base_currency`، `default_currency`، `supported_currencies`، `exchange_rates` |

خواننده‌های تایپ‌دار: `readAccessRestrictions()` خروجی
`{ maintenanceMode, registrationEnabled, submissionsEnabled, guestBrowsingEnabled, blockedCountries }`
با پیش‌فرض‌های `false, true, true, true, []` می‌دهد؛ `readAiSettings()` خروجی
`{ enabled, freeDailyLimit, premiumDailyLimit, defaultMaxAttempts, features }`
(با کلیدهای `assistant`، `recipe_generation`، `substitution`، `meal_planning`،
`image_recognition`).

نمونه — عوض‌کردن یک سوئیچ بدون deploy:

```ts
// ذخیره به‌عنوان scripts/set-config.ts و اجرا:
// node scripts/node-run.mjs scripts/set-config.ts
import { DatabaseSync } from 'node:sqlite';
import { AdminConfigRepository } from '../src/server/repositories/admin-config.repository.ts';

const db = new DatabaseSync(process.env.COOKELLA_DB ?? 'data/cookella.db');
const config = new AdminConfigRepository(db);
config.set({ id: 1, role: 'super_admin' }, { key: 'maintenance_mode', value: true });
console.log(config.readAccessRestrictions());
```

> خلأ اجرا: این پرچم‌ها توسط خواننده‌های تایپ‌دار خوانده می‌شوند، اما امروز هیچ
> صفحه یا مسیری `readAccessRestrictions()` را صدا نمی‌زند. تنظیم
> `maintenance_mode` فقط داده را عوض می‌کند، نه رفتار را.

---

## ۳. CMS: ماژول‌های صفحهٔ اصلی، SEO و نسخه‌بندی

### ۳.۱ ماژول‌های صفحهٔ اصلی

`src/server/repositories/homepage.repository.ts` (به‌همراه
`src/server/domain/homepage/assembly.ts` و
`src/server/domain/discovery/ranking.ts`).

- جدول `homepage_modules` (مایگریشن 0008) و جدول متعلق به خودش
  `homepage_module_items`.
- نوع‌ها: `hero`، `featured_cuisines`، `trending`، `new`، `seasonal`،
  `collections`، `search_prompt`، `custom`.
- فیلدها: `key`، `kind`، `title_en/fa` و `subtitle_en/fa` دوزبانه، `position`،
  `is_active`، `config` به‌صورت JSON (مثلاً `{ "limit": 4 }`) و پنجرهٔ زمانی
  `starts_at` / `ends_at`.
- متدهای نوشتن (همه `homepage.write` می‌خواهند و حسابرسی می‌شوند): `create`،
  `update`، `reorder(orderedKeys)`، `setFeaturedItems(moduleKey, items)`.
- بازنویسی‌های ویژه: ارجاع‌های مرتب از نوع `recipe`، `country`، `category` یا
  `collection`. خالی‌کردن فهرست، انتخاب پیش‌فرض محاسبه‌شده را برمی‌گرداند. ارجاع‌های
  اشاره‌کننده به دستورپخت منتشرنشده/حذف‌شده یا تاکسونومی غیرفعال در زمان اسمبل
  فیلتر می‌شوند.
- خواندن: `list({ includeInactive })`، `get(key)`، `listActive(atIso)`،
  `listFeaturedItems(moduleKey?)`.
- `assembleHomepage(db, { locale, now })` فقط ماژول‌های فعال و درون پنجره را به
  ترتیب `position` برمی‌گرداند، دوزبانه می‌کند (`en` ltr / `fa` rtl)، سقف هر نوع را
  اعمال می‌کند (`hero: 4`، `trending: 6`، `new: 6`، `seasonal: 6`،
  `collections: 6`) و `ORDER BY` را از نگاشت ثابتی می‌گیرد — ورودی کاربر هرگز به
  `ORDER BY` نمی‌رسد.

**خلأ:** هیچ چیزی صفحهٔ اصلی اسمبل‌شده را رندر نمی‌کند. صفحهٔ `/[locale]` وجود ندارد.

### ۳.۲ فرادادهٔ SEO

`src/server/repositories/seo.repository.ts` روی `seo_metadata` (مایگریشن 0008).

- نوع صفحه: `homepage`، `recipe`، `country`، `region`، `category`،
  `collection`، `static`، `tag`؛ زبان‌ها `en` و `fa`؛ یک ردیف پیش‌فرض برای هر
  `(entity_type, entity_id = 0, locale)`.
- ستون‌ها: `title` (قالب)، `description`، `canonical_path` (قالب نسبی locale مثل
  `/recipes/{slug}`)، `keywords`، `og_title`، `og_description`، `og_image`،
  `noindex`.
- متدها: `listPageMetadata`، `getPageMetadata`، `updatePageMetadata` (نیازمند
  `seo.write` و حسابرس‌شده)، `resolveMetadata({ pageType, locale, variables,
  siteName, baseUrl })`.
- `resolveMetadata` توکن‌های `{placeholder}` را پر می‌کند و title، description،
  مسیر canonical و نشانی مطلق، تصویر اجتماعی، فیلدهای Open Graph، دستور robots و
  `hreflang` برای `en`، `fa` و `x-default` را برمی‌گرداند. عوض‌کردن قالب canonical
  یک زبان، فوراً خروجی hreflang زبان دیگر را هم عوض می‌کند.
- اعتبارسنجی: مسیر canonical باید نسبی به ریشه باشد؛ تصویر اجتماعی باید مسیر نسبی یا
  نشانی `http(s)` باشد (`javascript:` و `data:` رد می‌شوند).
- پیش‌فرض‌های نبودِ هر نوع صفحه با `INSERT OR IGNORE` ساخته می‌شوند، پس ردیف‌های seed
  بازنویسی نمی‌شوند.

### ۳.۳ نسخه‌بندی، اصلاحیه‌ها و متن ایمنی

- `versions` (مایگریشن 0008): نمایش لحظه‌ای هر دستورپخت با `version_number`،
  `snapshot` (JSON)، `change_summary`، `created_by` و یکتایی برای
  `(recipe_id, version_number)`. **هیچ نویسنده‌ای ندارد**؛ مخزن جزئیات دستورپخت فقط
  `MAX(created_at)` را برای نمایش تاریخ «آخرین بازبینی» می‌خواند.
- `corrections`: برای هر دستورپخت `field`، `description`، `proposed_value`، وضعیت
  `open` | `accepted` | `rejected` | `duplicate`، `handled_by`،
  `resolution_note`. **هنوز هیچ کدی آن را نمی‌خواند و نمی‌نویسد.**
- `food_safety_content`: متن ایمنی دوزبانه که با `npm run seed` پر می‌شود و بیرون از
  seed مسیری ندارد.

پس: نسخه‌بندی **فقط در اسکیما آماده شده است**. به ویرایشگران تاریخچهٔ بازبینی وعده
ندهید.

---

## ۴. مدیریت گردش‌کار انتشار

`src/server/repositories/workflow.repository.ts` و تعریف‌های قانونی در
`src/server/domain/workflow/publication-workflow.ts`.

- جدول `publication_workflow_states` در اولین استفاده از هشت حالت قانونی ساخته
  می‌شود (یک ردیف برای هر حالت: `label_en/fa`، `description_en/fa`، `position`،
  `is_terminal`، `allowed_next` به‌صورت JSON، `is_enabled`).
- مدیر با `workflow.write` می‌تواند برچسب و توضیح بنویسد، ترتیب را عوض کند،
  فعال/غیرفعال کند و `allowed_next` را بازنویسی کند. **نمی‌تواند حالتی اضافه یا حذف
  کند** — مجموعه به قیدهای CHECK روی `submissions.status` و `recipes.status` قفل
  است.
- `applyTransition(actor, submissionId, targetState, { note })` گراف ذخیره‌شده و
  پرچم‌های فعال‌بودن را اعمال می‌کند، ارسال و دستورپخت متصل را به‌روز می‌کند و در
  همان savepoint ردیف حسابرسی می‌نویسد. این تنها مسیری است که همهٔ اقدام‌های مدیر
  محتوا از آن استفاده می‌کنند (راهنمای ۰۹).
- غیرفعال‌کردن یک حالت باعث می‌شود هر گذار به آن با `STATE_DISABLED` →
  `409 ILLEGAL_TRANSITION` شکست بخورد. عوض‌کردن گردش‌کار فعال در میانهٔ بازبینی
  سریع‌ترین راه زمین‌گیرکردن ارسال‌هاست؛ آگاهانه این کار را بکنید.

---

## ۵. طرح‌ها، حق دسترسی‌ها و کدهای تخفیف

کد: `src/server/repositories/billing.repository.ts`،
`src/server/domain/billing/{entitlements,currency,errors,payment-provider}.ts` و
`src/server/domain/coupons/service.ts`.

### ۵.۱ طرح‌ها و قیمت‌ها (از seed)

- جدول‌ها: `plans`، `plan_prices`، `entitlements`، `subscriptions`، `invoices`،
  `coupons`، `coupon_usage` (مایگریشن 0005).
- طرح‌های seed: `free` (سطح free، بدون دورهٔ آزمایشی)، `premium_monthly` و
  `premium_annual` (سطح premium، ۱۴ روز آزمایشی).
- قیمت‌های seed (واحد خرد): ماهانه ۹۹۹ USD / ۸۹۹ EUR / ۷۹۹ GBP / ۵۹۰٬۰۰۰٬۰۰۰ IRR
  (فقط ایران)؛ سالانه ۹٬۹۹۰ USD / ۸٬۹۹۰ EUR / ۷٬۹۹۰ GBP / ۵٬۹۰۰٬۰۰۰٬۰۰۰ IRR.
- تنظیمات پرداخت (`base_currency`، `default_currency`، `supported_currencies`،
  `exchange_rates`) زنده از `config` خوانده می‌شوند.
- متدهای مخزن: `listPlans`، `getPlanByCode`، `listPlanPrices`،
  `getPlanEntitlements`، `getUserEntitlements`، `getPlanPricing`،
  `purchasePlan`، `cancelSubscription`، `syncExpirations`، `billingHistory`،
  `listInvoices`، `listSubscriptionEvents`.

**خلأ:** هیچ CRUD مدیریتی برای طرح‌ها، قیمت‌ها و حق دسترسی‌ها نیست. ویرایش یعنی SQL
مستقیم یا گسترش اسکریپت seed. صفحه یا مسیر پرداخت هم وجود ندارد و ارائه‌دهندهٔ
پرداخت همان `LocalPaymentProvider` آفلاین است (شناسه‌های قطعی، تأیید همهٔ شارژها
مگر در تست).

### ۵.۲ حق دسترسی‌ها

`EntitlementService` هر تصمیم را از SQLite می‌گیرد: اشتراک جاری → طرح → ردیف‌های
`entitlements` → بازنویسی‌های اختیاری سطح کاربر. هیچ متدی سطح، طرح یا سقف را از
فراخوان نمی‌پذیرد، پس حالت کلاینت نمی‌تواند دسترسی ویژه بگیرد. اشتراک‌های منقضی پیش
از هر تصمیم همگام می‌شوند، بنابراین اشتراک تمام‌شده در همان بررسی بعدی تنزل می‌کند.

### ۵.۳ کدهای تخفیف

`CouponService` (با `new CouponService(db)` بسازید):

- ساختار: درصدی (۱ تا ۱۰۰) یا مبلغ ثابت بر حسب واحد خرد؛ محدودسازی اختیاری به یک
  طرح، ارز اختیاری، حداقل مبلغ سفارش، `starts_at` / `expires_at`، سقف کل
  `max_redemptions`، `per_user_limit` و `is_active`.
- `validate` / `validateCoupon({ code, planId, currency, amountCents, userId? })`
  نتیجه‌ای تفکیک‌شده با دلیل دقیق رد برمی‌گرداند:
  `coupon_not_found`، `coupon_inactive`، `coupon_not_yet_valid`، `coupon_expired`،
  `coupon_plan_mismatch`، `coupon_currency_mismatch`،
  `coupon_min_amount_not_met`، `coupon_exhausted`، `coupon_user_limit_reached`،
  `coupon_invalid`، `invoice_not_found`، `invoice_already_discounted`.
- `apply` / `applyCoupon({ invoiceId, code, userId? })` اعتبارسنجی می‌کند و سپس در
  یک savepoint مقدار `amount_cents` و `discount_cents` را روی صورت‌حساب می‌نویسد،
  ردیف `coupon_usage` ثبت می‌کند و `redemption_count` را یک بالا می‌برد.
- محاسبهٔ تخفیف با واحد خرد صحیح و واسطه‌های `BigInt` (گرد کردن half-up) انجام
  می‌شود — بدون خطای شناور.
- کدهای seed: `WELCOME20` (۲۰٪، ۱٬۰۰۰ بار، ۱ بار برای هر کاربر)، `ANNUAL30`
  (۳۰٪، فقط طرح سالانه، ۵۰۰ بار)، `SAVE5` (ثابت ۵۰۰ یعنی ۵ دلار تخفیف ماهانه)،
  `EXPIRED25` (عمداً منقضی).

**خلأ:** کدهای تخفیف فقط از seed می‌آیند؛ نه route مدیریتی دارند نه صفحه.

---

## ۶. jobها، سهمیه‌ها و هزینهٔ هوش مصنوعی

کد: `src/server/domain/ai/{jobs,quotas}.ts`. نام قابلیت‌ها: `assistant`،
`recipe_generation`، `substitution`، `meal_plan`، `image_recognition` (نام‌های
مستعار مثل `ai_assistant` / `meal_planning` نرمال می‌شوند).

- **jobها:** یک ردیف در `ai_jobs` برای هر فراخوانی — قابلیت (`type`)، وضعیت
  (`queued` | `running` | `success` که در پایگاه‌داده `succeeded` ذخیره می‌شود |
  `failed`)، `input_hash` قطعی از SHA-256، `output_ref`، `duration_ms`، هزینه به
  میکرو و ردیف هر تلاش در `ai_job_attempts`. تلاش‌ها محدودند (`maxAttempts`،
  پیش‌فرض ۳ از `ai_default_max_attempts` و سقف سخت). اگر همهٔ تلاش‌ها شکست بخورند →
  `ok: false` با `output: null`؛ خروجی ناقص ارائه‌دهنده دور ریخته می‌شود و هرگز ذخیره
  نمی‌شود. `listJobs(filter)`، `getJob`، `listAttempts`،
  `listRecognitionCorrections`.
- **سهمیه‌ها:** شمارندهٔ هر قابلیت در هر دوره (`day`، `week`، `month`، `total`) با
  کلید مرز دوره بر مبنای UTC. `check` / `assertAvailable` / `consume` /
  `listAvailability` / `getUsage`؛ قابلیت‌های ویژه برای حساب رایگان
  `AI_PREMIUM_FEATURE_REQUIRED` می‌دهند و اتمام سهمیه
  `AI_QUOTA_EXHAUSTED` با سقف، مصرف، زمان بازنشانی و پیام ارتقای ترجمه‌شده.
- **سوئیچ‌های دسترس‌پذیری** در هر فراخوانی از `config` خوانده می‌شوند: سوئیچ اصلی
  `ai_enabled`، سوئیچ هر قابلیت `ai_*_enabled` و سوئیچ‌های سطح طرح.
- **هزینه:** هزینهٔ تخمینی در دفتر افزایشی با واحد میکرو ثبت و با `aggregateCost`
  بر پایهٔ کاربر / قابلیت / دوره تجمیع می‌شود.

**وضعیت:** مدیریت از طریق کلیدهای `config` (بند ۲) و متدهای سرویس انجام می‌شود.
نه HTTP route هست، نه UI، و **ارائه‌دهندهٔ واقعی وجود ندارد** — تا وقتی کدی این
سرویس را صدا نزند هیچ job ساخته نمی‌شود.

---

## ۷. اعلان‌ها

`src/server/repositories/notification.repository.ts`؛ API در راهنمای ۰۹
(`GET /api/moderation/notifications` و
`POST /api/moderation/notifications/:id/read`).

- نوع‌ها: `account_verification`، `password_recovery`، `subscription`،
  `submission_status`، `moderation_outcome`، `comment`، `follow`، `system`،
  `digest`؛ کانال‌ها `in_app` و `email`.
- فقط ردیف‌های `in_app` ساخته می‌شوند؛ انتقال ایمیلی وجود ندارد و پیام‌های رمز و
  تأیید حساب به `local_outbox` می‌روند.

---

## ۸. دادهٔ حسابرسی و تحلیل

- `audit_log` (مایگریشن 0007 و `audit.repository.ts`): `actor_id`، `action`،
  `entity_type`، `entity_id`، `before_state`، `after_state`، `ip_address`،
  `user_agent`، `created_at`. هر مخزن مدیریتی در همان savepoint تغییر، ردیفش را
  اضافه می‌کند، پس نوشتن ناموفق هیچ ردیف بی‌سرپرستی باقی نمی‌گذارد. اقدام‌هایی که در
  کد دیده می‌شوند: `workflow.transition`، `moderation.<action>`، `report.<action>`
  و ردیف‌های به‌روزرسانی config/homepage/SEO.
- **هیچ UI یا route خواندن حسابرسی نیست.** برای گزارش اپراتوری، مستقیم جدول را
  بپرسید.
- `analytics_events` (مایگریشن 0007) **آماده شده ولی استفاده نمی‌شود** — نه
  نویسنده دارد نه خواننده در `src/`. هر وعده‌ای دربارهٔ گزارش‌گیری یا نگهداشت
  تحلیل، فعلاً بی‌معناست؛ اقلام مربوط به نگهداشت داده در PRD پیاده نشده‌اند.
- `notifications` و `outbox` از همان مایگریشن تنها جدول‌های رویدادمحور دیگرند.

---

## ۹. آپلودها: پردازش، سرو و نگهداشت

کد: `src/server/domain/security/uploads.ts`،
`src/server/repositories/upload.repository.ts` و مسیر
`src/app/api/uploads/[...key]/route.ts`.

**پذیرفته:** `image/jpeg`، `image/png`، `image/webp`، `image/gif`،
`image/avif`. **ردشده:** SVG، HTML، PDF، آرشیو، اسکریپت،
`application/octet-stream`.

دفاع لایه‌ای در هر آپلود:

۱. فهرست مجاز MIME، فهرست مجاز پسوند و هم‌خوانی پسوند با MIME.
۲. تشخیص بایت‌های جادویی باید با هر دو بخواند.
۳. **سقف ۵ مگابایت** بر پایهٔ طول واقعی بایت‌ها (۸ مگابایت برای
   `ai_recognition_input`).
۴. نام فایل فقط برای نمایش پاک‌سازی می‌شود؛ نام ذخیره‌شده UUID تازه است.
۵. محدودسازی مسیر: هر مسیر داخل ریشهٔ آپلود حل می‌شود و با `path.relative` بررسی
   می‌شود؛ سیم‌لینک رد می‌شود و پوشه هرگز سرو نمی‌شود.
۶. نوع محتوای سرو از پسوند اعتبارسنجی‌شدهٔ کلید ذخیره گرفته می‌شود، همراه با
   `X-Content-Type-Options: nosniff`، CSP محدودکننده و
   `Content-Disposition: inline`.

- نشانی‌ها: `GET|HEAD /api/uploads/<kind>/<yyyy>/<mm>/<uuid>.<ext>`؛ آداپتور
  **فقط GET و HEAD** صادر می‌کند، پس `POST` روی این مسیر route نیست.
- نوع‌ها: `general`، `review_photo`، `cooking_result_photo`،
  `ai_recognition_input`، `recipe_image`، `submission_image`، `profile_avatar`.
- فرادادهٔ پیوست در `upload_attachments` می‌نشیند: `id`، `kind`، `target_type`،
  `target_id`، `owner_id`، `storage_key`، `url`، `original_filename`،
  `mime_type`، `extension`، `size_bytes`، `sha256`، `caption`، `created_at`.
- اگر درج فراداده پس از ذخیرهٔ فایل شکست بخورد، فایل به‌صورت best-effort حذف
  می‌شود تا چیزی بی‌سرپرست نماند.
- **نگهداشت: هیچ سیاست نگهداشتی، هیچ پاک‌سازی زمان‌بندی‌شده و هیچ API حذف وجود
  ندارد.** فایل‌ها زیر `data/uploads` می‌مانند (`COOKELLA_DB` آن‌ها را جابه‌جا
  نمی‌کند؛ ریشه از فضای کاری مشتق می‌شود). حذف ردیف پیوست، فایل را حذف نمی‌کند.
  رشد دیسک و پاک‌سازی دستی را خودتان برنامه‌ریزی کنید.
- **خلأ:** اندپوینت `POST` آپلود وجود ندارد، پس فایل فقط با صدا زدن `storeUpload` /
  `attach*Photo` از کد ساخته می‌شود.

---

## ۱۰. پشتیبان‌گیری، بازیابی، seed و مایگریشن

| دستور | کار |
| --- | --- |
| `npm run db:migrate` | اعمال SQLهای اعمال‌نشده از `src/db/migrations/` (`0001` تا `0008`). پرچم‌ها: `--db <path>`؛ `COOKELLA_DB` را هم می‌خواند. |
| `npm run seed` | مایگریشن‌ها را اجرا و سپس کاتالوگ دوزبانهٔ نمونه را به‌صورت idempotent upsert می‌کند (تاکسونومی، ۲۶ دستورپخت، حساب‌های نمونه، طرح‌ها، قیمت‌ها، کدهای تخفیف، config، ماژول‌های صفحهٔ اصلی، SEO و متن ایمنی غذا). پرچم‌ها: `--db <path>`، `--dry-run`. |
| `npm run backup` | با `VACUUM INTO` یک عکس لحظه‌ای زمان‌دار و سلامت‌سنجی‌شده در `data/backups/` می‌سازد (`cookella-<timestamp>.db`). پرچم‌ها: `--db`، `--dir`. |
| `npm run restore -- data/backups/<file>.db` | پشتیبان را دو بار با `PRAGMA integrity_check` بررسی می‌کند، کنار مقصد آماده می‌کند، اتمیک جابه‌جا می‌کند و `-wal`/`-shm`/`-journal` قدیمی را پاک می‌کند. `--db <path>` اختیاری است. |

نکته‌ها:

- محل پایگاه‌داده: `COOKELLA_DB` اگر تنظیم شده باشد، وگرنه `./data/cookella.db`.
  فایل و پوشهٔ `data/` در اولین استفاده ساخته می‌شوند، در حالت WAL و با
  `foreign_keys` روشن. `data/` در git نادیده گرفته می‌شود — پایگاه‌داده و آپلودها را
  هرگز کامیت نکنید.
- پیش از بازیابی برنامه را متوقف کنید: اتصال‌های باز به همان فایل جایگزین‌شده اشاره
  می‌کنند. هر دو اسکریپت گزارش JSON چاپ می‌کنند و در خطا کد خروج غیرصفر می‌دهند.
- اعتبارنامه‌های seed: `admin@cookella.example` / `CookellaAdmin!2026`
  (super_admin) و `CookellaDemo!2026` برای `editor@`، `moderator@`،
  `translator@`، `demo@` و `chef@`. **پیش از هر دسترسی عمومی آن‌ها را عوض یا حذف
  کنید** و یادتان باشد `npm run seed` دوباره می‌سازدشان.
- `scripts/node-run.mjs` همان لانچری است که در نسخه‌های Node که لازم دارند
  `--experimental-sqlite` را اضافه می‌کند؛ برای هر اسکریپت دلخواه از آن استفاده
  کنید.

---

## ۱۱. خلأهای شناخته‌شده که عملیات را تحت تأثیر می‌گذارد

| بخش | واقعیت |
| --- | --- |
| build/اجرا | layout ریشه نیست؛ `next build` شکست می‌خورد؛ `npm start` اسکلت است |
| UI مدیریتی | وجود ندارد — نه برای config، صفحهٔ اصلی، SEO، گردش‌کار، کد تخفیف یا حسابرسی |
| UI مدیریت محتوا | وجود ندارد — فقط API (`/api/moderation/**`) |
| صفحهٔ اصلی عمومی | ماژول‌ها در کد اسمبل می‌شوند، صفحهٔ `/[locale]` نیست |
| sitemap / robots | فقط سازندهٔ خالص؛ `src/app/sitemap.ts` و `robots.ts` نیستند |
| پرچم‌های دسترسی | `maintenance_mode`، `registration_enabled` و… را هیچ سطحی اعمال نمی‌کند |
| نسخه‌بندی / اصلاحیه‌ها | فقط جدول؛ بدون نویسنده و خواننده |
| تحلیل | `analytics_events` بی‌استفاده، بدون نگهداشت |
| آپلود | فقط مسیر خواندن؛ بدون POST و بدون سیاست نگهداشت |
| طرح‌ها / کد تخفیف | فقط seed؛ بدون CRUD مدیریتی؛ بدون سطح پرداخت |
| اعلان‌ها | فقط درون‌برنامه‌ای؛ بدون انتقال ایمیل |
| محدودیت نرخ | در حافظهٔ هر پردازش، فقط روی مسیرهای auth |
| بهداشت مخزن | ۱۹۴ فایل `.npm/_cacache` کامیت شده |

---

## ۱۲. چک‌لیست اپراتور برای امروز

۱. **راه‌اندازی نکنید.** تأیید کنید `npx next build` هنوز شکست می‌خورد و هر
   استقرار عمومی را تا رفع layout ریشه و خطاهای تایپ متوقف نگه دارید.
۲. **مسیر پایگاه‌داده را تثبیت کنید.** `COOKELLA_DB` را با مسیر مطلق در محیط سرویس
   export کنید تا APIها، صفحه‌ها و اسکریپت‌ها همه یک فایل را ببینند.
۳. **پایگاه‌داده را آماده کنید.** `npm run db:migrate` و سپس `npm run seed` و گزارش
   JSON را بررسی کنید. اجرای دوبارهٔ seed بی‌خطر است (بر پایهٔ کلید طبیعی
   idempotent).
۴. **نخستین پشتیبان را بگیرید.** `npm run backup` و بررسی کنید که گزارش JSON از
   موفقیت سلامت‌سنجی بگوید. این کار را (با cron) پیش از هر تغییر داده تکرار کنید؛
   بازیابی نیازمند توقف برنامه است.
۵. **اعتبارنامه‌های seed را عوض کنید** — رمز admin/editor/moderator/demo را تغییر
   دهید یا آن ردیف‌ها را حذف کنید (یادتان باشد seed بعدی بازشان می‌سازد).
۶. **تنظیمات واقعی را با `AdminConfigRepository.set` بنویسید:** `site_name`،
   `default_locale`، `base_currency`، `supported_currencies`، `exchange_rates`؛
   سپس با `readAccessRestrictions()` و `readAiSettings()` مقدار مؤثر را بررسی کنید.
   یادتان باشد پرچم‌ها هنوز اعمال نمی‌شوند.
۷. **سوئیچ‌های AI را آگاهانه تنظیم کنید:** `ai_enabled` و کلیدهای هر قابلیت،
   به‌علاوهٔ `ai_free_daily_limit` / `ai_premium_daily_limit` /
   `ai_default_max_attempts`. چون ارائه‌دهنده‌ای وصل نیست، ماندن روی پیش‌فرض بی‌ضرر
   است.
۸. **پیش از هر فروش، دادهٔ پرداخت را بررسی کنید:** ردیف‌های `plans`، `plan_prices`،
   `entitlements` و کدهای تخفیف seed (`WELCOME20`، `ANNUAL30`، `SAVE5`). کدهای منقضی
   مثل `EXPIRED25` را غیرفعال کنید یا به‌عنوان دادهٔ نمونه نگه دارید.
۹. **پوشهٔ آپلود را بسازید** (`data/uploads`) با مجوز نوشتن برای کاربر برنامه و رشد
   آن را در پایش لحاظ کنید؛ یادتان باشد هیچ کار پاک‌سازی وجود ندارد.
۱۰. **جریان‌های حساب را سرتاسر بررسی کنید:** ثبت‌نام → ورود → خروج از طریق
    `/api/auth/*` و تأیید اینکه کوکی `cookella_session` ویژگی‌های `HttpOnly`،
    `SameSite=Lax` و `Secure` را دارد. یادتان باشد کدهای بازیابی فقط در
    `local_outbox` می‌نشینند و صفحهٔ بازنشانی رمز وجود ندارد.
۱۱. **مسیر مدیریت محتوا را با حساب moderator آزمایش کنید:**
    `GET /api/moderation/submissions`، سپس یک اقدام (مثلاً `request-changes`) و
    بررسی اینکه ردیف حسابرسی و اعلان درون‌برنامه‌ای ساخته شده‌اند.
۱۲. **برای خلأها چرخهٔ بازبینی بگذارید** — بدون UI مدیریتی، بدون صفحهٔ اصلی، بدون
    sitemap/robots، بدون مسیر ارسال مشارکت و بدون POST آپلود. تا وجود آن‌ها، هر
    ویرایش محتوا یک فراخوانی مخزن یا SQL مستقیم است و باید با برنامهٔ متوقف یا با
    توجه به `PRAGMA busy_timeout` روی فایل زنده انجام شود.
