# Cookella — جامعه، نظرها، ارسال دستورپخت و مدیریت محتوا

> **به‌روزرسانی (کامیت `2dc55c0` روی `orchestrator/run-3qj038s6`):** موانع تحویل که در این راهنما توصیف شده‌اند رفع شدند — `npm test` برابر ۷۱۸/۷۱۸، `npx tsc --noEmit` صفر خطا، `npm run build` هر دو مرحلهٔ PWA و `next build` را اجرا می‌کند، و اجرای دود برای `/en`، `/fa`، `/en/countries`، `/fa/categories`، `/en/search`، `/en/recipes/ghormeh-sabzi`، `/robots.txt` و `/sitemap.xml` کد ۲۰۰ برگرداند و صفحهٔ فارسی `<html lang="fa" dir="rtl">` دارد. هرجا در این راهنما نوشته شده شکافی باز است، همان یافته‌ای است که از آن زمان بسته شده؛ فهرست کامل و شکاف‌های باقی‌مانده در `00-qa-code-review.md` بخش «وضعیت رفع» آمده است.


راهنمای مشارکت‌کنندگان و مدیران محتوا: امتیاز و نظر، امکانات اجتماعی، ارسال
دستورپخت توسط کاربر، گردش‌کار تحریریه، آماده‌سازی با کمک هوش مصنوعی، صف گزارش‌ها و
اعلان‌های درون‌برنامه‌ای.

همهٔ مسیرها نسبت به ریشهٔ مخزن نوشته شده‌اند. نسخهٔ بررسی‌شده: شاخهٔ
`orchestrator/run-3qj038s6` از `ehssanehs/cookella` (PR #1). ارجاع‌های الزامات
(`PRD §x`) به `docs/COOKELLA-PRODUCT-REQUIREMENTS.md` اشاره دارند.

---

## ۰. وضعیت فعلی (اول این را بخوانید)

- **تست‌ها:** ۷۱۵ تست، ۷۱۴ موفق، ۱ ناموفق (`public/icons/icon-192.png` در PR
  منتشرشده نیست).
- **`npx next build` شکست می‌خورد:** layout ریشه (`src/app/layout.tsx`) وجود ندارد.
  **`npx tsc --noEmit` هم ۲۷۰ خطا دارد.**
- **چه چیزی HTTP API دارد:** اقدام‌های مدیریتی/تحریریه، صف گزارش‌ها و اعلان‌ها
  (`/api/moderation/**`)، به‌علاوهٔ auth، کتاب آشپزی و فهرست خرید (راهنماهای ۰۸ و
  ۱۰).
- **چه چیزی ندارد:** امتیازها، نظرهای نوشتاری، گزارش موفقیت پخت، لایک، کامنت،
  پروفایل سازنده، ارسال مشارکت و آپلود **فقط کد مخزن و دامنه دارند — بدون route و
  بدون صفحه**.
- **هیچ صفحهٔ UI** برای این بخش‌های جامعه و مدیریت محتوا وجود ندارد.
- **هوش مصنوعی قطعی و آفلاین است** (`AI_ASSIST_PROVIDER = 'local-deterministic'`) و
  ارائه‌دهندهٔ مدل بیرونی وجود ندارد. **ویدیوهای تولیدشده با AI خارج از محدوده‌اند.**
- **۱۹۴ فایل `.npm/_cacache`** در PR کامیت شده است.

---

## ۱. سه سیگنال بازخورد متفاوت — این‌ها را قاطی نکنید

| سیگنال | محل ذخیره | شکل | نمایش |
| --- | --- | --- | --- |
| **امتیاز ستاره‌ای** | `recipes.food_rating_avg/count`، `tutorial_rating_avg/count`؛ ردیف هر کاربر در `creator_recipe_ratings` | دو بُعد مستقل ۱ تا ۵: *کیفیت غذا* و *کیفیت آموزش* | میانگین‌های تجمیعی |
| **نظر نوشتاری** | `recipe_reviews` (`ReviewRepository`) | `rating` اختیاری ۱ تا ۵، `title` اختیاری، `body` الزامی، `language`، پیوست عکس اختیاری | یک نظر برای هر (دستورپخت، کاربر) |
| **گزارش موفقیت پخت** | `cooking_success_reports` (`ReviewRepository`) | `success` \| `partial` \| `failed` با یادداشت اختیاری | شمارش جدا برای هر نتیجه |

قواعدی که این‌ها را جدا نگه می‌دارد:

- هر دستورپخت **دو بُعد امتیاز** دارد (کیفیت غذا و کیفیت آموزش) و هر کدام ۱ تا ۵
  است. هر بُعد برای هر `(recipe, user)` ذخیره و میانگین دقیق آن محاسبه می‌شود.
- گزارش موفقیت پخت **هرگز** `reviewCount`، `ratingCount` یا `averageRating` را عوض
  نمی‌کند. `countCookingSuccessReports` و `getRecipeFeedbackSummary` شمارش نتیجه‌ها
  را جدا گزارش می‌کنند.
- هر کاربر حداکثر **یک نظر نوشتاری برای هر دستورپخت** دارد (قید یکتایی)؛ نوشتن
  دوباره همان ردیف را در جا ویرایش می‌کند (همان `id`، همان `created_at`،
  `updated_at` تازه). در ویرایش، `title`/`rating`/`photoAttachmentId` که فرستاده
  نشوند مقدار قبلی را نگه می‌دارند و `null` صریح آن‌ها را پاک می‌کند.

### فیلدها و محدودیت‌های نظر

| فیلد | قاعده |
| --- | --- |
| `rating` | عدد صحیح اختیاری ۱ تا ۵ (در غیر این صورت `INVALID_RATING`) |
| `title` | اختیاری، **حداکثر ۱۲۰ نویسه** (`TITLE_TOO_LONG`) |
| `body` | الزامی، trim شده، **حداکثر ۴٬۰۰۰ نویسه** (`BODY_TOO_LONG`) |
| `language` | `en` یا `fa` (`INVALID_LANGUAGE`) |
| `status` | `pending` \| `published` \| `hidden` \| `removed` (پیش‌فرض `published`) |
| `photoAttachmentId` | ارجاع اختیاری؛ نظر بدون عکس هم کار می‌کند |
| یادداشت گزارش موفقیت | **حداکثر ۱٬۰۰۰ نویسه** (`NOTE_TOO_LONG`) |
| `details` گزارش | **حداکثر ۲٬۰۰۰ نویسه** (`DETAILS_TOO_LONG`) |

**وضعیت: فقط مخزن.** نه route دارد نه صفحه؛ `ReviewRepository` با
`test/review.repository.test.mjs` آزموده می‌شود.

### مسیر عکس

عکس نظر، عکس نتیجهٔ پخت و ورودی تشخیص تصویر با ماژول ایمنی آپلود
(`attachReviewPhoto`، `attachCookingResultPhoto`، `attachRecognitionInputPhoto`)
ذخیره می‌شوند. قواعد: فقط **JPEG، PNG، WebP، GIF، AVIF**؛ **۵ مگابایت** برای هر
فایل (۸ مگابایت برای ورودی تشخیص تصویر)؛ پسوند، MIME اعلام‌شده و بایت‌های جادویی
باید با هم بخوانند؛ SVG به‌طور عمدی رد می‌شود. نام ذخیره‌شده UUID تولیدشده است و
سرو کردن فقط از طریق
`GET /api/uploads/<kind>/<yyyy>/<mm>/<uuid>.<ext>` با `nosniff` و CSP سخت‌گیرانه
انجام می‌شود.

**خلأ:** اندپوینت `POST` آپلود وجود ندارد، پس کاربر فعلاً نمی‌تواند عکس بارگذاری
کند؛ فقط مسیر خواندن در دسترس است (راهنمای ۱۰).

---

## ۲. اجتماعی: لایک، کامنت، اشتراک‌گذاری

#### لایک‌ها

- یک لایک برای هر `(target, user)`؛ نوع هدف `recipe` یا `comment`.
- شمارندهٔ ماندگار هر هدف در همان تراکنش ردیف لایک به‌روز می‌شود و هرگز زیر صفر
  نمی‌رود (`reconcileLikeCount` انحراف را اصلاح می‌کند).
- متدها: `like`، `unlike`، `toggleLike`، `isLiked`، `getLikeCount`، `listLikes`،
  `listUserLikes`.

#### کامنت‌ها

- نوع هدف: `recipe`، `collection`، `submission`.
- **فقط یک سطح پاسخ.** `MAX_COMMENT_DEPTH = 1`: پاسخ می‌تواند به کامنت سطح اول
  اشاره کند، هرگز به پاسخ دیگر.
- `body` الزامی، **حداکثر ۴٬۰۰۰ نویسه** (`BODY_TOO_LONG`).
- **حذف نرم:** ردیف به‌عنوان سنگ‌قبر باقی می‌ماند و متن نویسنده پاک می‌شود؛ این ردیف
  فقط به مدیران نشان داده می‌شود.
- دسترسی: نویسنده می‌تواند کامنت خودش را ویرایش یا حذف کند؛ مدیران می‌توانند هر
  کامنتی را حذف کنند. نقش‌های مدیر در اینجا: `super_admin`، `admin`،
  `content_admin`، `moderator`.
- متدها: `createComment`، `editComment`، `deleteComment`، `getComment`،
  `listComments`، `countComments`، `listUserComments`.

#### Payload اشتراک‌گذاری

`src/server/domain/social/share.ts` یک payload یکسان برای برگهٔ اشتراک وب،
خزنده‌های Open Graph و پیام‌رسان‌ها می‌سازد:

- `buildSharePayload(input)` و `buildRecipeSharePayload(subject, options)`.
- نشانی canonical همیشه پیشوند locale را دارد (`/en/...` یا `/fa/...`)؛ locale هرگز
  از کشور بازدیدکننده حدس زده نمی‌شود.
- لینک‌های intent هر کانال: `x`، `facebook`، `telegram`، `whatsapp`، `linkedin`،
  `email`، `pinterest`.
- خروجی شامل `openGraph`، `twitter`، `metaTags` آمادهٔ رندر، تصویر حل‌شده و مجموعه
  هشتگ پیش‌فرض (`Cookella,cooking,recipe`) است.
- `lang` و `direction` از locale پیروی می‌کنند (`fa` → `rtl`).

**وضعیت: فقط کتابخانه.** هیچ route برای `/api/social`، کامپوننت کامنت یا صفحه‌ای
وجود ندارد.

---

## ۳. پروفایل سازنده، دنبال‌کردن و آمار

کد: `src/server/repositories/creator.repository.ts` (بدون route و صفحه).

- **پروفایل:** `user_id` (کلید)، `display_name`، `bio`، `avatar_url`،
  `links_json`، `status` (`active` | `hidden`).
  متدها: `upsertProfile`، `getProfile`، `getPublicProfile`، `listPublicCreators`،
  `setProfileStatus`، `hideProfile`، `restoreProfile`، `deleteProfile`.
- **دنبال‌کردن:** جدول `creator_follows` با کلید اصلی
  `(follower_user_id, creator_user_id)` — دنبال‌کردن idempotent است و قید CHECK
  دنبال‌کردن خود را ممنوع می‌کند (`CANNOT_FOLLOW_SELF`). `unfollow` ردیف را برمی‌دارد.
  `getFollowerCount`، `listFollowers`، `listFollowing`.
- **نمای دستورپخت‌های منتشرشده:** `creator_published_recipes` با `status`
  (`draft` | `published` | `archived`) که شمارش دستورپخت منتشرشده و امتیازها را
  تغذیه می‌کند.
- **امتیازها:** `creator_recipe_ratings` برای هر کاربر `food_rating` و
  `tutorial_rating` (هر کدام ۱ تا ۵، هر کدام می‌تواند null باشد) نگه می‌دارد و
  میانگین دقیق از همین محاسبه می‌شود.
- **نتیجه‌های پخت:** `creator_cooking_results` — `rating` ۱ تا ۵، `note`،
  `photo_url`، `visibility` (`visible` | `hidden`)، `cooked_at`. بخش «نتیجه‌های
  اخیر پخت» را می‌سازد و `setCookingResultVisibility` و `deleteCookingResult` ابزار
  مدیریتی آن هستند.

---

## ۴. دستورپخت ارسالی کاربر و ماشین حالت تحریریه

### ۴.۱ حالت‌ها

حالت‌های قانونی (`domain/workflow/publication-workflow.ts`، هم‌راستا با قیدهای
CHECK روی `submissions.status` و `recipes.status`):

```
draft → submitted → under_review → changes_requested → submitted  (حلقه)
                                  → approved → published
                                  → rejected → archived
published و rejected و archived پایانی‌اند (این دو فقط به archived می‌روند)
```

جدول گذارهای پیش‌فرض (مدیران می‌توانند آن را تغییر دهند؛ راهنمای ۱۰):

| از | حالت‌های مجاز بعدی |
| --- | --- |
| `draft` | `submitted`، `archived` |
| `submitted` | `under_review`، `rejected`، `archived` |
| `under_review` | `changes_requested`، `approved`، `rejected`، `archived` |
| `changes_requested` | `submitted`، `archived` |
| `approved` | `published`، `rejected`، `archived` |
| `published` | `archived` |
| `rejected` | `archived` |
| `archived` | — |

این هشت حالت کم و زیاد نمی‌شود: مدیر می‌تواند برچسب و ترتیب را عوض کند، غیرفعال
کند یا گذارها را بازنویسی کند، اما نمی‌تواند حالتی بسازد یا حذف کند.

### ۴.۲ یک ارسال چیست

جدول `submissions` (مایگریشن 0003): `user_id`، `recipe_id` اختیاری، `title`،
`notes`، `status`، `assigned_editor_id`، `editor_notes`، `ai_assisted`،
`ai_review_status` (`none` | `pending` | `reviewed` | `rejected`) و زمان‌های
`submitted_at`، `reviewed_at`، `published_at`.

### ۴.۳ چه کسی چه کاری می‌تواند بکند

هر اقدام مدیریتی به مجوز `workflow.write` نیاز دارد که در اختیار `moderator`،
`editor`، `content_admin` و `super_admin` است. `translator` فقط `workflow.read`
دارد. `support`، `creator_manager`، `user`، `creator` و نقش‌های ناشناس پیش از هر
پرس‌وجوی SQL پاسخ `403 FORBIDDEN` (و در حالت بی‌نام `401 UNAUTHORIZED`) می‌گیرند.

| اقدام | مسیر (`POST`) | بدنه | گذار مجاز |
| --- | --- | --- | --- |
| تعیین بازبین | `/api/moderation/submissions/:id/assign-reviewer` | `{ reviewerId, note? }` | `submitted → under_review` (یا تعویض در حالت `under_review`) |
| درخواست اصلاح | `/api/moderation/submissions/:id/request-changes` | `{ reason }` (الزامی) | `under_review → changes_requested` |
| تأیید | `/api/moderation/submissions/:id/approve` | `{ note? }` | `under_review → approved` |
| رد | `/api/moderation/submissions/:id/reject` | `{ reason }` (الزامی) | `submitted`/`under_review`/`approved → rejected` |
| انتشار | `/api/moderation/submissions/:id/publish` | `{ note? }` | `approved → published` |
| بایگانی | `/api/moderation/submissions/:id/archive` | `{ note? }` | هر حالت غیربایگانی → `archived` |

مسیرهای خواندن:

```
GET /api/moderation/submissions?status=&limit=&offset=
GET /api/moderation/submissions/:id      (ارسال + آخرین تخصیص + کل تاریخچهٔ تخصیص)
```

### ۴.۴ اثر جانبی هر اقدام

در یک savepoint:

۱. ارسال **و دستورپخت متصل به آن** در گردش‌کار جابه‌جا می‌شوند
   (`submissions.status`، `submitted_at`، `reviewed_at`، `published_at`،
   `editor_notes`).
۲. تخصیص بازبین در `submission_reviewer_assignments` افزایشی ثبت می‌شود (بازبین،
   `assigned_by`، `assigned_at`) و در `submissions.assigned_editor_id` هم بازتاب
   می‌یابد.
۳. یک **اعلان درون‌برنامه‌ای** به زبان ترجیحی فرستنده (`en` یا `fa`) ساخته می‌شود.
۴. یک ردیف `audit_log` مخصوص اقدام (`moderation.<action>`) در کنار ردیف
   `workflow.transition` نوشته می‌شود.

حالت خطا: گذاری که گراف ذخیره‌شدهٔ گردش‌کار اجازه نمی‌دهد (یا حالتی که غیرفعال است)
**`409 ILLEGAL_TRANSITION`** با
`details: { workflowCode: "INVALID_TRANSITION" | "STATE_DISABLED", from, to }`
برمی‌گرداند و پایگاه‌داده دست‌نخورده می‌ماند. کدهای دیگر: 401 `UNAUTHORIZED`،
403 `FORBIDDEN`، 404 `NOT_FOUND`، 405 `METHOD_NOT_ALLOWED`،
422 `VALIDATION_ERROR`.

### ۴.۵ آماده‌سازی با کمک هوش مصنوعی (بازبینی انسانی الزامی)

`src/server/domain/submissions/ai-assist.ts` — `generateSubmissionSuggestions`
(نام مستعار `analyzeSubmission`)، `applyAcceptedHunks` (نام مستعار
`applySubmissionHunks`)، `listPendingHunks`، `fingerprintSubmission`.

خروجی یک **دیف ساخت‌یافته از hunk‌های مستقل و تک‌تک قابل بازبینی** است:

| نوع | پیشنهاد |
| --- | --- |
| `wording` | ویرایش نگارشی عنوان‌ها، توضیح‌ها، مراحل و نکته‌ها (فاصله‌های اضافه، نقطهٔ پایانی) |
| `structure` | مدت زمانی که در متن آمده ولی به‌عنوان داده ثبت نشده؛ نکات ایمنی که باید در فیلد جداگانهٔ safety-notes باشند |
| `missing-ingredient` | ماده‌ای که در روش آمده ولی در فهرست ساخت‌یافتهٔ مواد نیست |

تضمین‌های قطعی (PRD §19 — هوش مصنوعی نباید معنای آشپزی را بی‌صدا عوض کند):

۱. تولید پیشنهاد **هرگز چیزی را تغییر نمی‌دهد یا اعمال نمی‌کند**. پیشنهاد، رونوشت
   منجمد خودش از پیش‌نویس اصلی را دارد و هر hunk با `autoApply: false` و
   `requiresHumanReview: true` علامت می‌خورد.
۲. فقط `applyAcceptedHunks()` محتوای ویرایش‌شده تولید می‌کند و آن هم **دقیقاً
   شناسهٔ hunkهایی که انسان پذیرفته** را اعمال می‌کند. بقیه به‌عنوان کنارگذاشته‌شده
   گزارش می‌شوند.
۳. مادهٔ گمشده **فقط** وقتی به فهرست مواد اضافه می‌شود که hunk خودش پذیرفته شود.
۴. hunkها با نگهبان سخت‌گیرانهٔ `before` اعمال می‌شوند: دو hunk هم‌پوشانِ پذیرفته‌شده
   خطای تعارض (`HUNK_CONFLICT`) می‌دهند، نه بازنویسی خاموش متن.
۵. شناسهٔ ناشناس → `UNKNOWN_HUNK`؛ ورودی نامعتبر → `INVALID_INPUT`.
۶. ماژول قطعی، هم‌زمان (sync)، بدون وابستگی و آفلاین است: شبکه، ارائه‌دهنده، ساعت و
   تصادف در آن راه ندارند. نشان ارائه‌دهنده: `AI_ASSIST_PROVIDER = 'local-deterministic'`.

### ۴.۶ آنچه یک مشارکت‌کننده باید بداند

- هر ارسال به‌صورت **`draft`** شروع می‌شود؛ از آنجا فقط `draft → submitted` (یا
  `archived`) ممکن است.
- اگر ویرایشگر درخواست اصلاح کند، پس از اعمال بازخورد، پیش‌نویس شما به **`submitted`**
  برمی‌گردد؛ حلقه این است: `changes_requested → submitted → under_review`.
- رد شدن به‌جز بایگانی‌شدن برگشت‌پذیر نیست؛ گذار «بازگشایی» وجود ندارد.
- انتشار **مرحله‌ای جدا** پس از تأیید است.
- هر اقدام تحریریه یک اعلان درون‌برنامه‌ای به زبان ترجیحی شما می‌فرستد.
- پیشنهادهای ویرایشی هوش مصنوعی اختیاری‌اند و بدون پذیرش صریح هر hunk اعمال
  نمی‌شوند.
- **خلأ:** هیچ API یا صفحهٔ مشارکت‌کننده برای ساخت، ویرایش و ارسال وجود ندارد
  (`POST /api/submissions` نداریم) و اندپوینت آپلود عکس هم نیست. پیش‌نویس‌ها و
  ارسال‌ها فعلاً مستقیم در SQLite یا با اسکریپت seed ساخته می‌شوند.

---

## ۵. گزارش‌دهی و صف مدیریت محتوا

کد: `domain/moderation/report-{routes,queue,strings}.ts` و
`repositories/report.repository.ts`. زیر `/api/moderation/reports` سوار شده است.

### ۵.۱ ثبت گزارش (هر کاربر وارد‌شده)

```
POST /api/moderation/reports
{ "targetType": "recipe", "targetId": 42,
  "reason": "wrong_instructions", "details": "step 3 says 20 minutes, should be 2" }
```

- `targetType` یکی از `recipe`، `review`، `comment`، `submission`، `user`،
  `collection`.
- `reason` یکی از `wrong_instructions`، `missing_ingredient`، `spam`، `abuse`،
  `copyright`، `safety`، `inaccurate_allergen`، `other`.
- `details` اختیاری، **حداکثر ۲٬۰۰۰ نویسه**.
- شدت از دلیل استنتاج می‌شود: `safety` → critical؛
  `inaccurate_allergen`/`abuse`/`copyright` → high؛
  `wrong_instructions`/`missing_ingredient` → medium؛ `spam`/`other` → low.
- **گزارش‌های تکراری ادغام می‌شوند:** گزارش دوم همان گزارش‌دهنده روی همان هدف همان
  ردیف را استفاده می‌کند (همان id)، `reportCount` را یک بالا می‌برد، شدت را به
  بزرگ‌تر می‌رساند، متن و زمان اصلی را نگه می‌دارد و ردیف resolved/dismissed را به
  `open` باز می‌کند. پاسخ برای گزارش تازه 201 و برای تکراری 200 با
  `collapsed: true` است.

### ۵.۲ کار روی صف (مدیران: `workflow.write`)

```
GET /api/moderation/reports?status=&targetType=&targetId=&reason=&severity=
                           &minSeverity=&reporterId=&escalated=&limit=&offset=
GET /api/moderation/reports/:id
POST /api/moderation/reports/:id/resolve   { "action": "...", "note": "..." }
```

- صف فعال = `open` + `reviewing`، مرتب بر پایهٔ شدت (critical اول) و سپس قدیمی‌ترین.
  مقدار `status` می‌تواند `resolved`، `dismissed` یا `all` هم باشد.
- `limit` سقف دارد (۲۰۰ برای صف) و `offset` باید عدد صحیح نامنفی باشد.
- اقدام‌های حل: `dismiss`، `hide_content`، `warn_user`، `escalate`.
  گزارش پایانی دوباره قابل حل نیست (`REPORT_ALREADY_RESOLVED`، 409)؛ escalate گزارش
  را در صف فعال و با شدت critical و `escalated = true` نگه می‌دارد تا کسی آن را حل
  کند.
- هر حل، `report.<action>` را در `audit_log` می‌نویسد و یک اعلان ترجمه‌شدهٔ
  `moderation_outcome` به گزارش‌دهنده می‌فرستد؛ `warn_user` نویسندهٔ محتوا را هم
  خبر می‌کند.
- پنهان‌سازی واقعی است: دستورپخت → `archived` + `deleted_at`؛ نظر → `hidden`؛
  کامنت → سنگ‌قبر؛ ارسال → `archived`؛ کاربر → `suspended`؛ مجموعه → خصوصی. ردیف‌های
  پنهان از پرس‌وجوهای عمومی حذف می‌شوند ولی برای مدیران دیده و علامت‌خورده می‌مانند.
- نگاشت خطا: 401/403/404/405/409/422 با کد `ReportError` (مثلاً `TARGET_NOT_FOUND`،
  `REPORT_NOT_FOUND`).

### ۵.۳ هرزنامه و محدودیت نرخ

`src/server/domain/security/spam.ts` سه سیگنال را می‌سنجد و به‌جای حذف خاموش، قرنطینه
می‌کند: `link_density`، `repeat_submission`، `posting_velocity`. پیش‌فرض‌ها: حداقل
۲ لینک تا سنجش تراکم فعال شود، تراکم لینک ≥ ۰٫۲، سقف مطلق ۶ لینک، پنجرهٔ ۲۴ ساعته
برای محتوای یکسان (اولین تکرار علامت می‌خورد، آستانه ۱)، پنجرهٔ ۱۰ دقیقه‌ای برای
سرعت با حداکثر ۳ مورد قبلی از همان نوع. موارد علامت‌خورده با وضعیت `quarantined`
به صف قرنطینه می‌روند؛ دفتر محتوای نویسنده همیشه به‌روز می‌شود.

**وضعیت صادقانه:** `SpamGuard`، `evaluateSpamHeuristics` و سطل‌های نرخ برای
`comment`، `submission` و `ai` وجود دارند و تست شده‌اند، اما **امروز هیچ مسیری آن‌ها
را شارژ نمی‌کند** — چون route کامنت یا ارسال وجود ندارد. تنها محدودیت نرخ متصل،
روی مسیرهای auth است (راهنمای ۰۸). روی `POST /api/moderation/reports` هم محدودیت
مخصوص هر گزارش‌دهنده وجود ندارد.

---

## ۶. اعلان‌ها

`repositories/notification.repository.ts` و مسیرهای مدیریت محتوا:

```
GET  /api/moderation/notifications?limit=&type=&unreadOnly=true
POST /api/moderation/notifications/:id/read
```

- برای **هر کاربر وارد‌شده** در دسترس است و به اعلان‌های خودش محدود می‌شود.
- نوع‌ها: `account_verification`، `password_recovery`، `subscription`،
  `submission_status`، `moderation_outcome`، `comment`، `follow`، `system`،
  `digest`.
- کانال‌ها: `in_app` و `email`. در عمل فقط ردیف‌های `in_app` ساخته می‌شوند و انتقال
  ایمیلی وجود ندارد (`local_outbox` را در راهنمای ۰۸ ببینید).

**وضعیت: فقط API و بدون صفحه.**

---

## ۷. چک‌لیست مشارکت‌کننده

۱. ثبت‌نام کنید و حساب را تأیید کنید (راهنمای ۰۸).
۲. دستورپخت را آماده کنید: عنوان، مواد ساخت‌یافته (نام، مقدار، واحد، دسته)، مراحل
   مرتب با مدت/نکته/نکتهٔ ایمنی اختیاری.
۳. اگر ویرایش نگارشی می‌خواهید از پیشنهاد AI استفاده کنید؛ هر hunk را صریح بپذیرید —
   هیچ چیز بی‌صدا عوض نمی‌شود.
۴. پیش‌نویس را ارسال کنید (`draft → submitted`).
۵. اعلان‌های درون‌برنامه‌ای را دنبال کنید. اگر اصلاح خواسته شد، اعمال کنید و دوباره
   بفرستید (`changes_requested → submitted → under_review`).
۶. پس از تأیید، تحریریه منتشر می‌کند (`approved → published`)؛ دستورپخت تأییدشده
   خودکار عمومی نمی‌شود.
۷. برای اصلاح بعدی، روی دستورپخت گزارش ثبت کنید
   (`wrong_instructions` / `missing_ingredient` / `inaccurate_allergen`).

## ۸. کارهایی که فعلاً نمی‌توانید بکنید

- هیچ route یا صفحهٔ مشارکت‌کننده برای ارسال، پیش‌نویس یا وضعیت ارسال نیست.
- هیچ route برای نظر، امتیاز، گزارش موفقیت پخت، لایک، کامنت، پروفایل و دنبال‌کردن
  سازنده یا آپلود وجود ندارد.
- هیچ UI برای مدیر یا مدیر محتوا نیست؛ هر اقدام مدیریتی یک فراخوانی API است.
- هیچ ارسال ایمیلی نیست — اعلان‌ها فقط درون‌برنامه‌ای‌اند و کدهای بازیابی در
  `local_outbox` می‌نشینند.
- سنجش هرزنامه و سطل‌های نرخ کامنت/ارسال به هیچ مسیری وصل نیستند.
