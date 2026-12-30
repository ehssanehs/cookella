# Cookella — حساب کاربری، کتاب آشپزی شخصی، فهرست خرید و برنامه غذایی

> **به‌روزرسانی (کامیت `2dc55c0` روی `orchestrator/run-3qj038s6`):** موانع تحویل که در این راهنما توصیف شده‌اند رفع شدند — `npm test` برابر ۷۱۸/۷۱۸، `npx tsc --noEmit` صفر خطا، `npm run build` هر دو مرحلهٔ PWA و `next build` را اجرا می‌کند، و اجرای دود برای `/en`، `/fa`، `/en/countries`، `/fa/categories`، `/en/search`، `/en/recipes/ghormeh-sabzi`، `/robots.txt` و `/sitemap.xml` کد ۲۰۰ برگرداند و صفحهٔ فارسی `<html lang="fa" dir="rtl">` دارد. هرجا در این راهنما نوشته شده شکافی باز است، همان یافته‌ای است که از آن زمان بسته شده؛ فهرست کامل و شکاف‌های باقی‌مانده در `00-qa-code-review.md` بخش «وضعیت رفع» آمده است.


راهنمای کاربر نهایی برای ثبت‌نام و ورود، مدیریت ترجیحات و رضایت‌نامه، و استفاده از
کتاب آشپزی شخصی، فهرست خرید و برنامه غذایی.

همهٔ مسیرها نسبت به ریشهٔ مخزن نوشته شده‌اند. نسخهٔ بررسی‌شده: شاخهٔ
`orchestrator/run-3qj038s6` از `ehssanehs/cookella` (PR #1). ارجاع‌های الزامات
(`PRD §x`) به `docs/COOKELLA-PRODUCT-REQUIREMENTS.md` اشاره دارند.

---

## ۰. وضعیت فعلی (اول این را بخوانید)

- **تست‌ها:** ۷۱۵ تست، ۷۱۴ موفق، ۱ ناموفق. تست ناموفق دنبال فایل
  `public/icons/icon-192.png` است که در PR منتشرشده وجود ندارد.
- **`npx next build` شکست می‌خورد:** فایل `src/app/layout.tsx` (layout ریشه) وجود
  ندارد، پس هیچ صفحه‌ای ساخته یا سرو نمی‌شود. **`npx tsc --noEmit` هم ۲۷۰ خطا
  گزارش می‌کند.**
- **صفحه‌هایی که وجود دارند:** `/[locale]/login`، `/[locale]/register`،
  `/[locale]/forgot-password`، به‌علاوهٔ صفحه‌های کشف/جست‌وجو/جزئیات دستورپخت و
  حالت پخت.
- **صفحه‌ای برای این بخش‌ها نیست:** ترجیحات/پروفایل، کتاب آشپزی، فهرست خرید و
  برنامهٔ غذایی. این‌ها فقط از طریق ماژول‌های دامنه و — در مواردی که پایین‌تر
  گفته شده — از طریق API در دسترس‌اند.
- **وضعیت API:** کتاب آشپزی و فهرست خرید route handler واقعی دارند
  (`/api/cookbook/**` و `/api/shopping/**`). **ترجیحات و برنامهٔ غذایی هیچ API
  ندارند** و فقط کتابخانه‌ای هستند.
- **۱۹۴ فایل `.npm/_cacache`** در PR کامیت شده است.
- **هوش مصنوعی قطعی و آفلاین است** (بدون LLM بیرونی)؛ پرداخت با ارائه‌دهندهٔ
  محلی و آفلاین به‌همراه کد تخفیف انجام می‌شود؛ **ویدیوهای تولیدشده با هوش مصنوعی
  خارج از محدوده** هستند.

---

## ۱. ثبت‌نام، ورود، خروج و بازیابی رمز

کد: `src/server/domain/auth/{accounts,passwords,session,tokens,routes,strings}.ts` و
آداپتور انتقال `src/app/api/auth/[[...segments]]/route.ts`.

### ۱.۱ نحوهٔ کار

| کار | سرویس | HTTP | نتیجه |
| --- | --- | --- | --- |
| ثبت‌نام | `registerAccount` | 201 | ساخت حساب + ردیف ترجیحات + اولین نشست، در یک تراکنش |
| ورود | `loginAccount` → `session.login` | 200 | ردیف نشست جدید، به‌روزرسانی `users.last_login_at` |
| خروج | `logoutAccount` → `session.logout` | 200 | ابطال نشست و پاک‌کردن کوکی |
| درخواست کد بازیابی | `requestPasswordRecovery` | 200 | توکن بازیابی + یک ردیف در `local_outbox` (فقط حساب‌های فعال) |

قواعدی که روی همهٔ درخواست‌ها اعمال می‌شود:

- **ایمیل** با `trim()` و `toLowerCase()` نرمال می‌شود، حداکثر ۳۲۰ نویسه باشد، با
  الگوی `^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$` بخواند و نویسهٔ کنترلی نداشته
  باشد.
- **رمز عبور** در ثبت‌نام باید **حداقل ۸ نویسه** و حداکثر **۱۰۲۴ بایت UTF-8** باشد.
  در ورود فقط سقف طول بررسی می‌شود، نه حداقل طول؛ پس رمزهای کوتاه قدیمی هم کار
  می‌کنند.
- **نام نمایشی** الزامی است (توضیح در کد آن را اختیاری می‌نامد، اما
  `validateRegistrationInput` مقدار خالی یا نبودِ آن را رد می‌کند)، trim می‌شود،
  حداکثر ۱۰۰ نویسه و بدون نویسهٔ کنترلی.
- **زبان ترجیحی** `en` یا `fa` است؛ هر مقدار دیگری خطای اعتبارسنجی می‌دهد. پیش‌فرض
  `en`.
- ایمیل تکراری **`409 EMAIL_TAKEN`** برمی‌گرداند (بررسی داخل تراکنش نوشتن هم انجام
  می‌شود تا دو ثبت‌نام هم‌زمان هر دو موفق نشوند).
- ایمیل ناشناس و رمز نادرست هر دو **یک پاسخ عمومی `401 INVALID_CREDENTIALS`**
  می‌دهند؛ وجود حساب هیچ‌گاه افشا نمی‌شود. برای ایمیل ناشناس هم یک بررسی scrypt روی
  هشِ ساختگی اجرا می‌شود تا زمان پاسخ هم چیزی لو ندهد.
- حساب‌های غیرفعال (`users.status <> 'active'`) پس از رمز صحیح
  **`403 ACCOUNT_DISABLED`** می‌گیرند.
- بدنهٔ درخواست حداکثر **۱۶ کیلوبایت** است؛ JSON خراب یا بزرگ‌تر
  `400 VALIDATION_ERROR` می‌دهد.

### ۱.۲ اندپوینت‌ها

هر چهار مسیر فقط `POST` هستند. هر متد دیگر → `405 METHOD_NOT_ALLOWED` با هدر
`allow: POST`. زیرمسیر ناشناس → `404 NOT_FOUND`.

```
POST /api/auth/register
  { "email": "cook@example.com", "password": "●", "displayName": "Sara",
    "preferredLanguage": "fa" }

POST /api/auth/login
  { "email": "cook@example.com", "password": "●" }

POST /api/auth/logout          (بدون بدنه؛ کوکی خوانده می‌شود)

POST /api/auth/recovery
  { "email": "cook@example.com" }
```

پاسخ موفق:

```json
{ "ok": true,
  "user": { "id": 7, "email": "...", "displayName": "Sara",
            "role": "user", "status": "active", "preferredLanguage": "fa" },
  "session": { "id": 12, "userId": 7, "createdAt": "...", "expiresAt": "..." },
  "messageKey": "auth.register.success", "message": "..." }
```

خروج `{ ok, revoked, messageKey, message }` برمی‌گرداند. بازیابی فقط
`{ ok, messageKey, message }` می‌دهد و نشانگر داخلی outbox هرگز سریال نمی‌شود.

قالب خطا:

```json
{ "ok": false,
  "error": { "code": "VALIDATION_ERROR", "messageKey": "auth.validation.passwordTooShort",
             "message": "...", "details": { "field": "password", "errors": [ ... ] } } }
```

کدها و وضعیت‌ها: `VALIDATION_ERROR` 400، `EMAIL_TAKEN` 409،
`INVALID_CREDENTIALS` 401، `ACCOUNT_DISABLED` 403، `RATE_LIMITED` 429،
`NOT_FOUND` 404، `METHOD_NOT_ALLOWED` 405، `INTERNAL_ERROR` 500.

متن پیام بر اساس `Accept-Language`، پارامتر `?locale=fa` یا فیلد `locale` در بدنه
— به همین ترتیب — از دیکشنری `en`/`fa` ترجمه می‌شود.

### ۱.۳ کوکی نشست

- نام: `cookella_session`؛ مقدار: توکن base64url به طول ۴۳ نویسه (۲۵۶ بیت از
  `randomBytes`).
- ویژگی‌هایی که `buildSessionCookie` می‌نویسد: `Max-Age=2592000` (۳۰ روز)،
  `Path=/`، `Expires=<اکنون + Max-Age>`، `HttpOnly`، `SameSite=Lax`، `Secure`.
- فقط هش SHA-256 ذخیره می‌شود (`sessions.token_hash`)؛ توکن خام یک‌بار و تنها در
  هدر `Set-Cookie` برمی‌گردد.
- عمر پیش‌فرض نشست **۳۰ روز** و سقف مجاز ۳۶۶ روز است.
- خروج با همان ویژگی‌ها اما `Max-Age=0` و انقضای گذشته پاسخ می‌دهد. این کار
  idempotent و بدون افشای وجود نشست است: توکن ناشناس یا بدشکل هم `200` با
  `revoked: false` می‌گیرد.
- `Secure` به‌صورت پیش‌فرض روشن است. توسعهٔ محلی روی `localhost` کار می‌کند
  (مرورگرها آن را محیط امن می‌شمارند)، اما روی دامنهٔ دلخواه با HTTP ساده کوکی
  ذخیره نمی‌شود.
- `rotateSession` و `logoutAllForUser` در ماژول نشست وجود دارند ولی روی HTTP
  در دسترس نیستند.

### ۱.۴ بازیابی رمز — واقعاً چه اتفاقی می‌افتد

۱. `POST /api/auth/recovery` با هر ایمیلی همان بدنهٔ ۲۰۰ را برمی‌گرداند؛ چه حساب
   وجود داشته باشد چه نه.
۲. برای حساب **فعال**، یک توکن یک‌بارمصرف با عمر **۱ ساعت** ساخته می‌شود
   (`DEFAULT_TOKEN_TTL_SECONDS.password_recovery = 3600`؛ توکن تأیید حساب
   پیش‌فرض ۲۴ ساعت). فقط هش SHA-256 در `auth_tokens` می‌نشیند.
۳. یک ردیف متناظر در `local_outbox` نوشته می‌شود که `body` آن کد خام و زمان انقضا
   را دارد. برای ایمیل ناشناس، حساب غیرفعال یا درخواست تکراری چیزی نوشته نمی‌شود.
۴. **هیچ ایمیلی ارسال نمی‌شود** — اتصال SMTP وجود ندارد و امروز `local_outbox`
   همان مکانیزم تحویل است.

> **خلأ:** هیچ اندپوینت یا صفحه‌ای وجود ندارد که کد بازیابی را مصرف کند و رمز جدید
> بگذارد. تابع `completePasswordReset` در `domain/auth/tokens.ts` این کار را
> پیاده کرده (توکن را مصرف می‌کند، رمز را اعمال می‌کند و نشست‌ها را با دلیل
> `password_reset` باطل می‌کند) اما هیچ‌جا صدا زده نمی‌شود. تا رسیدن آن مسیر،
> اپراتور باید رمز را با همان تابع دامنه عوض کند یا دوباره seed بزند.

### ۱.۵ محدودیت نرخ

`src/server/domain/security/rate-limit.ts` — سطل‌های توکن، یک نمونه در هر پردازش
(در حافظه).

| اندپوینت | به‌ازای کلاینت | به‌ازای حساب |
| --- | --- | --- |
| `login` (بازیابی هم از همین استفاده می‌کند) | ۱۰ در دقیقه | ۵ در ۵ دقیقه |
| `registration` | ۵ در ۱۰ دقیقه | ۳ در ساعت |
| `submission` | ۵ در ۱۰ دقیقه | ۳ در ساعت |
| `comment` | ۲۰ در دقیقه | ۱۰ در دقیقه |
| `ai` | ۱۰ در دقیقه | ۵ در ۱۰ دقیقه |

- `client` از `X-Forwarded-For` (اولین hop)، سپس `X-Real-IP` و در نهایت مقدار
  ثابت `unknown-client` ساخته می‌شود؛ `account` ایمیل با حروف کوچک است.
- عبور از سطل → **`429 RATE_LIMITED`** با `Retry-After` و هدرهای
  `RateLimit-Limit` / `RateLimit-Remaining` / `RateLimit-Reset`.
- امروز فقط مسیرهای auth این محدودیت را اعمال می‌کنند. سطل‌های `submission`،
  `comment` و `ai` تعریف و تست شده‌اند ولی هیچ مسیری آن‌ها را شارژ نمی‌کند
  (راهنمای ۰۹).
- چون شمارنده‌ها درون‌پردازشی‌اند، ری‌استارت آن‌ها را پاک می‌کند و چند نمونه
  آن‌ها را با هم شریک نمی‌شوند.

### ۱.۶ اجرای گام‌به‌گام

```bash
# ۱. ساخت حساب (کوکی در فایل ذخیره می‌شود)
curl -sS -c cookies.txt -X POST http://localhost:3000/api/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"cook@example.com","password":"CorrectHorse1","displayName":"Sara","preferredLanguage":"en"}'

# ۲. ورود مجدد
curl -sS -c cookies.txt -X POST http://localhost:3000/api/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"cook@example.com","password":"CorrectHorse1"}'

# ۳. بررسی کوکی
grep cookella_session cookies.txt

# ۴. خروج (ابطال سمت سرور + پاک‌شدن کوکی)
curl -sS -b cookies.txt -c cookies.txt -X POST http://localhost:3000/api/auth/logout
```

حساب‌های نمونهٔ seed (رمز `CookellaDemo!2026` و برای ادمین
`CookellaAdmin!2026`): `demo@cookella.example` (user)،
`chef@cookella.example` (creator)، `moderator@cookella.example`،
`editor@cookella.example`، `translator@cookella.example` و
`admin@cookella.example` (super_admin).

### ۱.۷ وضعیت رابط کاربری

صفحه‌های `/[locale]/login`، `/[locale]/register` و `/[locale]/forgot-password`
وجود دارند و `src/components/auth/AuthForm.tsx` (کامپوننت `'use client'`) را داخل
`AuthShell` رندر می‌کنند، با `lang`/`dir` برگرفته از locale. فرم ثبت‌نام روی ورودی
رمز `minlength="8"` می‌گذارد. خود صفحه‌ها تا افزودن layout ریشه (بند ۰) رندر
نمی‌شوند.

---

## ۲. ترجیحات و رضایت‌نامهٔ حریم خصوصی

کد: `src/server/domain/preferences/preferences-service.ts`. جدول‌ها:
`user_preferences` و `consents` (مایگریشن 0001).

**وضعیت API و UI: نه route دارد، نه صفحه.** هر چه پایین‌تر می‌آید قرارداد سرویس
است و فقط با `test/preferences-service.test.mjs` آزموده می‌شود.

### ۲.۱ فیلدها

| فیلد | نوع | قاعده |
| --- | --- | --- |
| `preferredLanguage` | `en` \| `fa` | هم‌زمان در `users.preferred_language` هم نوشته می‌شود |
| `measurementUnits` | `metric` \| `imperial` | |
| `dietaryPreferences` | فهرست رشته | حداکثر ۵۰ مورد، هر مورد حداکثر ۸۰ نویسه، تکراری‌ها حذف |
| `allergensExcluded` | فهرست رشته | همان قواعد فهرست |
| `skillLevel` | `beginner` \| `intermediate` \| `advanced` | |
| `favouriteCuisines` | فهرست رشته | همان قواعد فهرست |
| `preferredDurationMinutes` | عدد صحیح یا `null` | ۱ تا ۱۴۴۰ |
| `notificationPreferences` | شیء بولی | حداکثر ۳۰ کلید، الگوی کلید `^[A-Za-z][A-Za-z0-9_.-]*$`، حداکثر ۶۴ نویسه |
| `marketingConsent` | بولی | فقط opt-in؛ هرگز استنتاج نمی‌شود |
| `privacyNoticeAccepted` | بولی | هنگام ذخیره الزامی است |
| `policyVersion` | رشته | پیش‌فرض `"1"`، حداکثر ۳۲ نویسه |

انواع رضایت: `terms`، `privacy`، `marketing`، `analytics`، `cookies`.

### ۲.۲ قواعد رضایت

- `updatePreferences` **الزاماً** به `privacyNoticeAccepted: true` نیاز دارد — در
  نخستین ذخیره یا هر ذخیره‌ای بعد از پس‌گرفتن رضایت حریم خصوصی. اگر رضایت فعالی
  نباشد و مقدار `true` داده نشود، `ConsentRequiredError` پرتاب می‌شود
  (کد `CONSENT_REQUIRED`، HTTP 400، `field: "privacyNoticeAccepted"`).
- فرستادن `privacyNoticeAccepted: false` رضایت فعال را پس می‌گیرد و سپس همان خطا
  را پرتاب می‌کند؛ ذخیرهٔ ترجیحات بدون رضایت هرگز ممکن نیست.
- ثبت‌نام هیچ رضایتی ثبت نمی‌کند؛ نقطهٔ رضایت، اولین ذخیرهٔ ترجیحات است.
- `marketingConsent: true` یک رکورد رضایت `marketing` با نسخهٔ سیاست می‌نویسد و
  `false` آن را پس می‌گیرد و ردیف opt-out صریح در تاریخچهٔ رضایت می‌گذارد. این مقدار
  هرگز از پذیرش سیاست حریم خصوصی استنتاج نمی‌شود.
- `getPreferences` خروجی `{ preferences, activeConsents, consentHistory }` می‌دهد و
  در صورت نبود، ردیف ترجیحات را می‌سازد.
- هر اعطا یا پس‌گرفتن، یک ردیف افزایشی (append-only) در `consents` با `granted`،
  `policy_version`، `granted_at` و `revoked_at` است.

### ۲.۳ نمونه (سمت سرور)

```ts
import { updatePreferences, getPreferences } from './src/server/domain/preferences/preferences-service.ts';

updatePreferences(db, 7, {
  preferredLanguage: 'fa',
  measurementUnits: 'metric',
  allergensExcluded: ['peanut', 'shellfish'],
  skillLevel: 'beginner',
  preferredDurationMinutes: 30,
  privacyNoticeAccepted: true,
});

const snapshot = getPreferences(db, 7);
```

---

## ۳. کتاب آشپزی شخصی

کد: `src/server/domain/cookbook/{routes,surface,export,print,sorting,strings}.ts` و
مخزن `src/server/repositories/cookbook.repository.ts`. هر مسیر به یک
`cookella_session` معتبر نیاز دارد؛ بدون آن
`401 { "error": { "code": "UNAUTHORIZED" } }` (همراه با هدر
`WWW-Authenticate: Cookie realm="cookbook"`) می‌گیرید.

**وضعیت UI: فقط API، صفحه ندارد.**

### ۳.۱ چه چیزی نگه می‌دارد

| بخش | توضیح |
| --- | --- |
| علاقه‌مندی‌ها | یک ردیف برای هر (کاربر، دستورپخت)؛ ترتیب `recently_added` (پیش‌فرض)، `alphabetical` یا `rating` |
| مجموعه‌ها | نام، توضیح اختیاری، نمایش `private` (پیش‌فرض) یا `shared`؛ آیتم‌های مرتب؛ امکان تغییر ترتیب |
| یادداشت‌های خصوصی | یک یادداشت برای هر (کاربر، دستورپخت)؛ برای دیگران نامرئی است، حتی در خروجی export دیگران |
| تاریخچهٔ پخت | هر رخداد «این را پختم» با تاریخ، تعداد نفر، امتیاز شخصی ۱ تا ۵ و یادداشت اختیاری |
| دستورپخت‌های ذخیره‌شدهٔ AI | دستورپخت‌های تولیدشده که از جریان AI نگه داشته شده‌اند، کلیدشده با `generationJobId` |
| خروجی و چاپ | JSON، Markdown یا سند HTML مستقل برای چاپ |

### ۳.۲ اندپوینت‌ها

درون handler می‌توان مسیر را با `/en` یا `/fa` پیشوند کرد؛ اما آداپتور Next همیشه
آن را با مسیر لخت `/cookbook` صدا می‌زند، پس پاسخ‌های `/api/...` از دیکشنری
انگلیسی استفاده می‌کنند.

| متد | مسیر | بدنه | کار |
| --- | --- | --- | --- |
| GET | `/cookbook` | — | یک‌نگاه کلی: علاقه‌مندی‌های مرتب، مجموعه‌ها، یادداشت‌ها، تاریخچه، AI ذخیره‌شده |
| GET | `/cookbook/favorites?sort=recently_added\|alphabetical\|rating` | — | علاقه‌مندی‌ها |
| POST | `/cookbook/favorites` | `{ recipeId }` | افزودن (201) |
| GET | `/cookbook/favorites/:recipeId` | — | یک علاقه‌مندی |
| DELETE | `/cookbook/favorites/:recipeId` | — | حذف |
| GET | `/cookbook/collections` | — | مجموعه‌ها با آیتم‌های مرتب |
| POST | `/cookbook/collections` | `{ name, description?, visibility? }` | ساخت (201) |
| GET | `/cookbook/collections/:id` | — | جزئیات |
| PATCH/PUT | `/cookbook/collections/:id` | `{ name?, description?, visibility? }` | ویرایش |
| DELETE | `/cookbook/collections/:id` | — | حذف |
| POST | `/cookbook/collections/:id/items` | `{ recipeId, position? }` | افزودن دستورپخت (201) |
| DELETE | `/cookbook/collections/:id/items/:recipeId` | — | حذف دستورپخت |
| PUT | `/cookbook/collections/:id/order` | `{ recipeIds: [...] }` | تغییر ترتیب |
| GET | `/cookbook/notes` | — | همهٔ یادداشت‌های من |
| GET | `/cookbook/notes/:recipeId` | — | یک یادداشت |
| PUT/POST | `/cookbook/notes/:recipeId` | `{ body }` | ثبت یادداشت |
| DELETE | `/cookbook/notes/:recipeId` | — | حذف یادداشت |
| GET | `/cookbook/history` | — | تاریخچهٔ پخت |
| POST | `/cookbook/history` | `{ recipeId, personalRating?, servings?, notes?, cookedAt? }` | ثبت پخت (201) |
| DELETE | `/cookbook/history/:entryId` | — | حذف یک ردیف |
| GET | `/cookbook/saved-ai` (همچنین `ai-recipes`) | — | دستورپخت‌های AI ذخیره‌شده |
| POST | `/cookbook/saved-ai` | `{ generationJobId, title, recipeId?, locale?, snapshot? }` | ذخیره (201، idempotent برای هر job) |
| DELETE | `/cookbook/saved-ai/:id` | — | حذف |
| GET | `/cookbook/export?format=json\|markdown` | — | دانلود پیوست |
| GET | `/cookbook/print` | — | نمای HTML برای چاپ |

نام‌های مستعار مرتب‌سازی در خواندن: `title`/`name`/`a-z` → `alphabetical`،
`recent`/`newest`/`added` → `recently_added`، `top`/`highest_rated` → `rating`.
هر مقدار دیگر → `400 INVALID_SORT`.

### ۳.۳ اعتبارسنجی‌هایی که به آن‌ها می‌خورید

- نام مجموعه — الزامی، trim شده، **حداکثر ۲۰۰ نویسه** (`400 INVALID_INPUT`).
- `visibility` مجموعه — دقیقاً `private` یا `shared`؛ پیش‌فرض `private`.
- `position` — عدد صحیح `0…max`؛ خارج از بازه → `INVALID_POSITION`.
- تغییر ترتیب — `recipeIds` باید آرایه‌ای شامل همهٔ آیتم‌های مجموعه باشد؛ در غیر
  این صورت `INVALID_REORDER`.
- متن یادداشت — الزامی، غیرخالی، **حداکثر ۲۰٬۰۰۰ نویسه**.
- `personalRating` — عدد صحیح **۱ تا ۵**؛ نوع نادرست → `INVALID_RATING`.
- `servings` — عدد مثبت.
- `cookedAt` — هر رشته‌ای که `new Date()` بتواند بخواند؛ در غیر این صورت
  `INVALID_INPUT`.
- دستورپخت AI — `generationJobId` و `title` الزامی‌اند (نام از قاعدهٔ ۲۰۰ نویسه
  پیروی می‌کند)؛ ذخیرهٔ دوم برای همان job همان ردیف قبلی را برمی‌گرداند.
- شناسهٔ دستورپخت در علاقه‌مندی‌ها یا مجموعه‌ها در برابر کاتالوگ بررسی نمی‌شود؛
  مخزن همان ارجاع را ذخیره می‌کند.
- کدهای وضعیت: `400` ورودی نامعتبر، `404` مجموعه/مسیر ناشناس، `405` متد نادرست،
  `409` تعارض دیگر، `401` ورود نکرده‌اید.

### ۳.۴ خروجی و چاپ

- `GET /cookbook/export?format=json` → `cookella-cookbook.json` با
  `content-type: application/json`.
- `GET /cookbook/export?format=markdown` → `cookella-cookbook.md` با
  `text/markdown`. قالب ناشناس → `400 INVALID_FORMAT`.
- هر دو به‌صورت پیوست با `cache-control: no-store` و
  `x-content-type-options: nosniff` ارسال می‌شوند. ردیف‌های خروجی دوباره با کاربر
  درخواست‌کننده تطبیق داده می‌شوند، پس یادداشت‌های کاربر دیگر هرگز در سند شما
  نمی‌آید.
- `GET /cookbook/print` یک صفحهٔ HTML مستقل برمی‌گرداند: فقط استایل درون‌خطی، بدون
  لینک، دکمه، ورودی، فرم یا اسکریپت، بدون منبع بیرونی، متن HTML-escape شده و
  `lang`/`dir` از locale (`fa` → `rtl`). با
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`
  محافظت می‌شود.

### ۳.۵ اجرای گام‌به‌گام

```bash
# نمای کلی
curl -sS -b cookies.txt http://localhost:3000/api/cookbook

# افزودن به علاقه‌مندی‌ها و فهرست الفبایی
curl -sS -b cookies.txt -X POST http://localhost:3000/api/cookbook/favorites \
  -H 'content-type: application/json' -d '{"recipeId":"ghormeh-sabzi"}'
curl -sS -b cookies.txt 'http://localhost:3000/api/cookbook/favorites?sort=alphabetical'

# ساخت مجموعهٔ خصوصی و گذاشتن دو دستورپخت در آن
curl -sS -b cookies.txt -X POST http://localhost:3000/api/cookbook/collections \
  -H 'content-type: application/json' -d '{"name":"Weeknight","description":"Under 30 minutes"}'
curl -sS -b cookies.txt -X POST http://localhost:3000/api/cookbook/collections/COLLECTION_ID/items \
  -H 'content-type: application/json' -d '{"recipeId":"ghormeh-sabzi"}'

# یادداشت خصوصی
curl -sS -b cookies.txt -X PUT http://localhost:3000/api/cookbook/notes/ghormeh-sabzi \
  -H 'content-type: application/json' -d '{"body":"Use less lime."}'

# ثبت پخت با امتیاز شخصی
curl -sS -b cookies.txt -X POST http://localhost:3000/api/cookbook/history \
  -H 'content-type: application/json' \
  -d '{"recipeId":"ghormeh-sabzi","personalRating":5,"servings":4,"notes":"Tasty"}'

# خروجی و چاپ
curl -sS -b cookies.txt -o cookbook.md 'http://localhost:3000/api/cookbook/export?format=markdown'
curl -sS -b cookies.txt http://localhost:3000/api/cookbook/print -o cookbook.html
```

---

## ۴. فهرست خرید

کد: `src/server/domain/shopping/{routes,render,strings}.ts`، مخزن
`src/server/repositories/shopping.repository.ts` و جدول‌های
`user_shopping_lists` / `user_shopping_list_items`.

**وضعیت UI: فقط API و صفحه ندارد. یک نمای HTML فقط‌خواندنی و دسترس‌پذیر در
`GET /api/shopping-lists/:id?format=html` موجود است.**

### ۴.۱ نحوهٔ کار

- هر فهرست `title`، `status` (`active` | `completed` | `archived`)،
  `sourceType` (`manual` | `recipe` | `recipes` | `meal_plan`)،
  `sourceRecipeIds` و `servingsMultiplier` دارد.
- **افزودن دستورپخت** (`POST /shopping-lists/:id/recipes` با
  `{ recipeId, servings? }`) اجزای ساخت‌یافتهٔ دستورپخت را می‌خواند، ردیف‌های قبلی
  همان دستورپخت را در این فهرست حذف می‌کند و سپس آن‌ها را **مقیاس‌شده** از تعداد
  نفر پایهٔ دستورپخت به `servings` (پیش‌فرض: تعداد پایه) اضافه می‌کند. هر ردیف
  `recipeId` و `ingredientKey` را برای ردیابی نگه می‌دارد.
- **ترکیب چند دستورپخت** یعنی افزودن چند دستورپخت به یک فهرست. اندپوینت جداگانه‌ای
  برای «ترکیب» و ضریب جداگانه‌ای وجود ندارد؛ مقیاس‌کردن با `servings` در هر افزودن
  بیان می‌شود.
- **آیتم دستی** (`POST /shopping-lists/:id/items`) متن آزاد می‌گیرد: `name`
  (الزامی)، `quantity` (بزرگ‌تر یا مساوی ۰، پیش‌فرض ۰)، `unit` (پیش‌فرض `g`)،
  `category` (پیش‌فرض `other`).
- **تجمیع بدون تکرار:** نمای تجمیعی ردیف‌هایی را ادغام می‌کند که نام نرمال‌شده
  (حساسیت به بزرگی حروف و فاصله یکسان‌شده)، واحد متعارف، دسته **و** وضعیت خریداری
  آن‌ها یکسان باشد و مقادیر را جمع می‌زند. پس `500 g` و `0.5 kg` از یک قلم به یک
  ردیف تبدیل می‌شوند، اما ردیف خریداری‌شده هرگز ردیف خریداری‌نشده را جذب نمی‌کند.
  مقادیر تا ۶ رقم اعشار گرد می‌شوند.
- **گروه‌بندی** با ترتیب ثابت فروشگاهی: `produce`، `protein`، `seafood`، `dairy`،
  `grains`، `bakery`، `pantry`، `spices`، `condiments`، `frozen`، `beverages`،
  `other`.
- **علامت‌زدن خریداری‌شده** (`PATCH .../items/:itemId` با `{ purchased: boolean }`)
  مقدار `purchased_at` را تنظیم یا پاک می‌کند. `clear-purchased` فقط ردیف‌های
  خریداری‌شده را حذف می‌کند.
- همهٔ پرس‌وجوها به شناسهٔ کاربر مالک محدودند؛ فهرست کاربر دیگر
  `404 LIST_NOT_FOUND` می‌دهد و قابل تغییر نیست.

### ۴.۲ اندپوینت‌ها

| متد | مسیر | بدنه | کار |
| --- | --- | --- | --- |
| GET | `/shopping-lists` | — | فهرست‌های من |
| POST | `/shopping-lists` | `{ title, sourceType?, servingsMultiplier? }` | ساخت (201) |
| GET | `/shopping-lists/:id` | — | نمای تجمیعی (JSON، یا با `?format=html` به‌صورت HTML) |
| PATCH | `/shopping-lists/:id` | `{ title?, status? }` | تغییر نام / وضعیت |
| DELETE | `/shopping-lists/:id` | — | حذف |
| POST | `/shopping-lists/:id/recipes` | `{ recipeId, servings? }` | افزودن دستورپخت (201) |
| GET | `/shopping-lists/:id/items` | — | ردیف‌های خام ذخیره‌شده |
| POST | `/shopping-lists/:id/items` | `{ name, quantity?, unit?, category? }` | آیتم دستی (201) |
| PATCH | `/shopping-lists/:id/items/:itemId` | `{ purchased }` | خریداری‌شده / نشده |
| DELETE | `/shopping-lists/:id/items/:itemId` | — | حذف ردیف |
| POST | `/shopping-lists/:id/clear-purchased` | — | حذف فقط ردیف‌های خریداری‌شده |
| POST | `/shopping-lists/from-meal-plan` | `{ plan, from?, to?, title? }` | ساخت فهرست از برنامهٔ غذایی (201) |

پاسخ نمای تجمیعی `{ list, items, groups, totals }` است. رندر `?format=html` (یا
`Accept: text/html`) یک صفحهٔ مستقل با `<html lang dir>` از locale، یک
`<section aria-labelledby>` برای هر دسته با `<h2 id>` مخصوص خود، و یک جفت
`<label for>`/چک‌باکس برای هر ردیف برمی‌گرداند.

### ۴.۳ اعتبارسنجی

- `title` الزامی، غیرخالی و **حداکثر ۱۶۰ نویسه**؛ تغییر نام همین قاعده را دارد.
- `status` باید `active`، `completed` یا `archived` باشد.
- `quantity` باید عدد متناهی بزرگ‌تر یا مساوی ۰ باشد؛ `servings` باید بزرگ‌تر از ۰.
- `purchased` باید بولی باشد، در غیر این صورت `400 INVALID_INPUT`.
- دستورپخت ناشناس → `404 RECIPE_NOT_FOUND`؛ دستورپخت بدون تعداد نفر پایهٔ مثبت →
  `422 INVALID_RECIPE`؛ فهرست یا آیتم ناشناس → `404`.
- نقض مالکیت با «پیدا نشد» تفاوتی ندارد (۴۰۴).
- درخواست بی‌نام → `401 UNAUTHORIZED`.

### ۴.۴ اجرای گام‌به‌گام

```bash
# ساخت فهرست
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists \
  -H 'content-type: application/json' -d '{"title":"Weekend shop"}'

# افزودن دو دستورپخت (ترکیب) با تعداد نفر متفاوت
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/LIST_ID/recipes \
  -H 'content-type: application/json' -d '{"recipeId":"ghormeh-sabzi","servings":6}'
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/LIST_ID/recipes \
  -H 'content-type: application/json' -d '{"recipeId":"tahchin","servings":4}'

# یک ردیف دستی، سپس خواندن نمای ادغام‌شده و گروه‌بندی‌شده
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/LIST_ID/items \
  -H 'content-type: application/json' -d '{"name":"bread","quantity":2,"unit":"piece","category":"bakery"}'
curl -sS -b cookies.txt http://localhost:3000/api/shopping-lists/LIST_ID

# نمای HTML دسترس‌پذیر
curl -sS -b cookies.txt 'http://localhost:3000/api/shopping-lists/LIST_ID?format=html'

# تیک زدن یک آیتم و سپس حذف تیک‌خورده‌ها
curl -sS -b cookies.txt -X PATCH http://localhost:3000/api/shopping-lists/LIST_ID/items/ITEM_ID \
  -H 'content-type: application/json' -d '{"purchased":true}'
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/LIST_ID/clear-purchased
```

---

## ۵. برنامهٔ غذایی

کد: `src/server/domain/meal-plans/{plan,shopping-list,index}.ts`.

**وضعیت: فقط ماژول دامنه — نه جدول پایگاه‌داده، نه مخزن، نه API و نه صفحه.**
برنامهٔ غذایی یک payload از نوع JSON است که خودتان می‌سازید؛ تنها چیزی که ذخیره
می‌شود فهرست خرید تولیدشده از آن است.

### ۵.۱ مدل برنامه

```ts
{
  title: "Week 1",              // الزامی
  startDate: "2026-01-05",      // YYYY-MM-DD
  endDate:   "2026-01-11",      // شامل روز پایانی
  householdSize: 4,             // اختیاری
  locale: "en",                 // اختیاری، en | fa
  entries: [
    { date: "2026-01-05", mealType: "dinner", recipeId: "ghormeh-sabzi", servings: 4,
      title: "Ghormeh Sabzi", notes: "double the herbs" }
  ]
}
```

- `mealType` یکی از `breakfast`، `brunch`، `lunch`، `dinner`، `supper`، `snack`
  (در ورودی حساس به بزرگی حروف نیست و نرمال می‌شود).
- تاریخ‌ها روز تقویمی سخت‌گیرانه‌اند: `2026-02-30` رد می‌شود (خطای `MealPlanError`
  با کد `INVALID_DATE`).
- انتخاب `from`/`to` شامل هر دو سر بازه است؛ `from` بعد از `to` →
  `INVALID_RANGE`؛ بازهٔ بیش از **۳۶۶ روز** → `INVALID_RANGE`.
- `servings` هر ردیف باید عدد مثبت باشد؛ `recipeId` خالی → `INVALID_PLAN`.
- شکل نامعتبر برنامه `MealPlanError` با کدهای `INVALID_PLAN`، `INVALID_DATE` و
  `INVALID_RANGE` می‌دهد که مسیر خرید آن را به `400 INVALID_INPUT` نگاشت می‌کند.

### ۵.۲ ساخت فهرست خرید از برنامه

```
POST /api/shopping-lists/from-meal-plan
{ "plan": { ...مانند بالا... }, "from": "2026-01-05", "to": "2026-01-07",
  "title": "Shopping for week 1" }
```

رفتار:

۱. فقط ردیف‌های داخل `[from, to]` انتخاب می‌شوند (پیش‌فرض: بازهٔ خود برنامه).
   ردیف‌های بیرون بازه به‌عنوان کنارگذاشته‌شده گزارش می‌شوند.
۲. تعداد نفر **به‌ازای هر دستورپخت** در کل بازه جمع می‌شود؛ پس دستورپختی که سه روز
   پخته می‌شود، یک‌بار با تعداد نفر جمع‌شده اضافه می‌شود.
۳. هر دستورپخت از مسیر مقیاس‌کردن مخزن خرید می‌گذرد و با قواعد تجمیع بند ۴.۱ ادغام
   می‌شود → ردیف‌های بدون تکرار و گروه‌بندی‌شده بر پایهٔ دسته.
۴. فهرست جدید با `sourceType: 'meal_plan'` و شناسهٔ متمایز دستورپخت‌ها به‌عنوان
   منشأ علامت می‌خورد؛ عنوان پیش‌فرض `Meal plan: <plan title>` است.
۵. اگر یکی از دستورپخت‌ها پیدا نشود، فهرست نیمه‌ساخته حذف و خطا برگردانده می‌شود
   (HTTP 400 / `ShoppingError`) تا فهرست ناقص باقی نماند.

پاسخ شامل `{ list, items, groups, totals, range, recipes, entries }` است؛ `range`
روزها و تاریخ‌های پوشش‌داده‌شده و `entries` تعداد ردیف‌های شامل و کنارگذاشته‌شده را
می‌گوید.

### ۵.۳ اجرای گام‌به‌گام

```bash
curl -sS -b cookies.txt -X POST http://localhost:3000/api/shopping-lists/from-meal-plan \
  -H 'content-type: application/json' -d '{
    "plan": {
      "title": "Week 1",
      "startDate": "2026-01-05",
      "endDate": "2026-01-11",
      "entries": [
        {"date":"2026-01-05","mealType":"dinner","recipeId":"ghormeh-sabzi","servings":4},
        {"date":"2026-01-07","mealType":"dinner","recipeId":"ghormeh-sabzi","servings":4}
      ]
    },
    "from": "2026-01-05",
    "to": "2026-01-07"
  }'
```

ذخیره، ویرایش و استفادهٔ مجدد از برنامه به لایهٔ ماندگاری نیاز دارد که هنوز وجود
ندارد؛ payload را ورودی گذرا بدانید.

---

## ۶. مرجع سریع محدودیت‌ها

| بخش | محدودیت |
| --- | --- |
| رمز عبور | حداقل ۸ نویسه (ثبت‌نام)، حداکثر ۱۰۲۴ بایت UTF-8 |
| ایمیل | حداکثر ۳۲۰ نویسه، بخش دامنه باید نقطه داشته باشد |
| نام نمایشی | الزامی، حداکثر ۱۰۰ نویسه |
| نشست | پیش‌فرض ۳۰ روز، حداکثر ۳۶۶ روز |
| توکن بازیابی | ۱ ساعت، یک‌بارمصرف |
| توکن تأیید حساب | ۲۴ ساعت، یک‌بارمصرف |
| نام مجموعه | حداکثر ۲۰۰ نویسه |
| یادداشت خصوصی | حداکثر ۲۰٬۰۰۰ نویسه |
| امتیاز شخصی | عدد صحیح ۱ تا ۵ |
| عنوان فهرست خرید | حداکثر ۱۶۰ نویسه |
| فهرست ترجیحات | حداکثر ۵۰ مورد، هر مورد حداکثر ۸۰ نویسه |
| مدت ذخیره‌شده | ۱ تا ۱۴۴۰ دقیقه |
| کلیدهای اعلان | حداکثر ۳۰ |
| بازهٔ برنامهٔ غذایی | حداکثر ۳۶۶ روز |
| آپلود (کتابخانه) | ۵ مگابایت، فقط JPEG/PNG/WebP/GIF/AVIF (راهنمای ۱۰) |

## ۷. کارهایی که فعلاً نمی‌توانید بکنید

- layout ریشه نیست → هیچ صفحه‌ای رندر نمی‌شود و `npx next build` شکست می‌خورد.
- برای ترجیحات، رضایت‌نامه، کتاب آشپزی، فهرست خرید و برنامهٔ غذایی صفحهٔ UI نیست.
- برای ترجیحات و برنامهٔ غذایی route ندارد.
- اندپوینت یا صفحه‌ای برای نهایی‌کردن بازیابی رمز با کد وجود ندارد؛ کدها فقط در
  `local_outbox` نوشته می‌شوند.
- هیچ ارسال ایمیلی وجود ندارد.
- ذخیره‌سازی برنامهٔ غذایی وجود ندارد (payload بسازید و فهرست خرید بگیرید).
- اندپوینت آپلود عکس نیست (فقط `GET /api/uploads/...`؛ راهنمای ۱۰ را ببینید).
