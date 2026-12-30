# Cookella — قابلیتها و امکانات

> **به‌روزرسانی (کامیت `2dc55c0` روی `orchestrator/run-3qj038s6`):** موانع تحویل که در این راهنما توصیف شده‌اند رفع شدند — `npm test` برابر ۷۱۸/۷۱۸، `npx tsc --noEmit` صفر خطا، `npm run build` هر دو مرحلهٔ PWA و `next build` را اجرا می‌کند، و اجرای دود برای `/en`، `/fa`، `/en/countries`، `/fa/categories`، `/en/search`، `/en/recipes/ghormeh-sabzi`، `/robots.txt` و `/sitemap.xml` کد ۲۰۰ برگرداند و صفحهٔ فارسی `<html lang="fa" dir="rtl">` دارد. هرجا در این راهنما نوشته شده شکافی باز است، همان یافته‌ای است که از آن زمان بسته شده؛ فهرست کامل و شکاف‌های باقی‌مانده در `00-qa-code-review.md` بخش «وضعیت رفع» آمده است.


این سند، منطقه به منطقه توضیح میدهد که محصول چه کار میکند و هر قابلیت دقیقاً کجای کد قرار دارد.

همهٔ مسیرها نسبت به ریشهٔ مخزن نوشته شدهاند. شاخهٔ بررسیشده:
`orchestrator/run-3qj038s6` از مخزن `ehssanehs/cookella` (PR #1)، در HEAD `c17b04e`.
ارجاعهای `PRD §x` به `docs/COOKELLA-PRODUCT-REQUIREMENTS.md` اشاره دارند.

> قبل از هر چیز واقعیت را بپذیریم: Cookella امروز یک **هستهٔ دامنهٔ بزرگ و خوبتستشده بههمراه
> سطح وب ناقص** است. بخش عمدهٔ رفتار محصول بهصورت ماژولهای خالص TypeScript و ریپازیتوریهای
> SQL پارامتری وجود دارد و با `node --test` پوشش داده شده؛ اما فقط کشف/مرور، جستوجو، صفحهٔ
> دستور پخت، حالت پخت و احراز هویت صفحهٔ واقعی دارند. فهرست شکافها در بخش ۲۳ آمده است.

## ۱. ساختار کد

| لایه | مسیر | توضیح |
| --- | --- | --- |
| صفحههای App Router | `src/app/[locale]/…`، `src/app/page.tsx` | ۱۳ فایل `page.tsx` |
| مسیرهای API | `src/app/api/{auth,cookbook,moderation,shopping,uploads}` | آداپتور نازک با `[[...segments]]` |
| منطق دامنه | `src/server/domain/<area>/` | بدون I/O تا حد امکان، دارای تست واحد |
| ریپازیتوریها | `src/server/repositories/` | SQL پارامتری روی `DatabaseSync` از `node:sqlite` |
| اسکیما | `src/db/migrations/0001…0008*.sql`، `src/db/schema.ts` | ۸ مهاجرت، بدون ORM |
| چندزبانگی | `src/server/i18n/*`، فایلهای `strings.ts`/`dictionary.ts` هر دامنه | دیکشنری `en` و `fa` |
| PWA | `src/server/pwa/*`، `public/sw.js`، `public/manifest*.webmanifest` | تولیدشده با `scripts/build-pwa.mjs` |
| اسکریپتهای عملیاتی | `scripts/{db-migrate.mjs,seed.ts,backup.ts,restore.ts}` | مهاجرت، دادهکاوی اولیه، پشتیبانگیری، بازیابی |
| کامپوننتها | `src/components/{discovery,recipes,search,cooking,auth}` | سرور-کامپوننت، جز موارد مبتنی بر هوک |

پشتهٔ اجرا: Node >= 24، Next 16.5.3، React 19.3.1، TypeScript 7.1.2. فایل SQLite در
`COOKELLA_DB` یا `./data/cookella.db`؛ آپلودها در `./data/uploads`؛ پشتیبانها در
`./data/backups`. پوشهٔ `data/` در git نادیده گرفته شده است. نه ORM داریم، نه سرویس بیرونی،
نه کلید API، و نه هیچ فراخوان شبکه در زمان اجرا یا تست.

## ۲. کشف، مرور و طبقهبندی

### مدل طبقهبندی
- جدولهای `countries`، `regions`، `categories`، `tags` — در `src/db/migrations/0001_core_identity_taxonomy.sql`.
- کشورها `code` (دو حرفی)، `slug`، `name_en`، `name_fa`، `native_name`، توضیح دوزبانه، `flag_emoji`، `is_active` و `sort_order` دارند.
- دستهبندیها خودارجاعاند (`parent_id`) با `icon` و نام/توضیح دوزبانه؛ تگها `kind`/`slug` دارند.
- `slug` مستقل از زبان است؛ زبان فقط تعیین میکند کدام ستون نام/توضیح خوانده شود و کدام پیشوند URL استفاده کند.

### سطحهای قابل مرور
- صفحهها: `/[locale]/countries`، `/[locale]/countries/[slug]`، `/[locale]/regions`، `/[locale]/regions/[slug]`، `/[locale]/categories`، `/[locale]/categories/[slug]`.
- سازندهٔ صفحهها: `src/server/domain/discovery/country-region-pages.ts` و `category-pages.ts`؛ متنها از `dictionary.ts` میآیند (کلیدهای یکسان برای هر زبان، جایگذاری `{placeholder}`)؛ `empty-state.ts` برای حالت خالی.
- دسترسی به داده: `src/server/repositories/taxonomy.repository.ts` و `recipe-discovery.repository.ts` (`CARD_COLUMNS`، `READABLE_FROM`، `envelope`، `rowToCard` — مشترک میان همهٔ فهرستها و همیشه محدود به دستور پختهای منتشرشده و حذفنشده).

### ماژولهای رتبهبندیشدهٔ صفحهٔ اصلی
- جدول `homepage_modules` در `src/db/migrations/0008_cms_seo_versioning.sql`: `kind` یکی از `hero | featured_cuisines | trending | new | seasonal | collections | search_prompt | custom`، عنوان و زیرعنوان دوزبانه (`title_*`/`subtitle_*`)، `position`، `is_active`، پیکربندی `config` بهصورت JSON و یک پنجرهٔ زمانی اختیاری `starts_at`/`ends_at`.
- اسمبل: `assembleHomepage` در `src/server/domain/homepage/assembly.ts` آرایهای از `HomepageModuleView` میسازد (کارت دستور پخت، کشور، دستهبندی، کالکشن)، ماژولهای غیرفعال یا خارج از بازهٔ زمانی را حذف میکند و سقف هر نوع را اعمال میکند (`hero: 4`، `trending: 6`، `new: 6`، `seasonal: 6`، `collections: 6`). ترتیب از یک نقشهٔ ثابت از عبارتهای SQL میآید (`hero`/`trending` بر اساس `popularity_score` و سپس `food_rating_avg`، `new` بر اساس `published_at DESC`)؛ ورودی کاربر هرگز به `ORDER BY` نمیرسد.
- امتیازدهی: `src/server/domain/discovery/ranking.ts` — `decayRating`، `computePopularScore`، `computeTrendingScore`، `rankPopular`، `rankTrending`، `rankNewest`، `rankSeasonal`، `seasonForMonth`، `seasonForDate`، `rankFeaturedCuisines` و وزنهای قابل تنظیم (`DEFAULT_POPULAR_WEIGHTS`، `DEFAULT_TRENDING_WEIGHTS`).
- ریپازیتوری: `src/server/repositories/homepage.repository.ts`. شکاف پوشش: هنوز صفحهای در `/[locale]` این ماژولها را رندر نمیکند (بخش ۲۳).

### جستوجو و فیلتر
- الگوی «وضعیت در URL»: `src/server/domain/search/query-state.ts`. هر پارامتر یک کلید کوئری است: `q`، `ingredient`، `country`، `category`، `difficulty`، `diet`، `exclude`، `minPrep`/`maxPrep`، `minCook`/`maxCook`، `minTime`/`maxTime`، `minServings`/`maxServings`، `minRating`، `minPopularity`، `premium`، `sort`، `page`، `pageSize`. مقادیر کراندار میشوند (`pageSize` حداکثر ۴۸، `page` حداکثر ۱۰۰۰۰۰، فیلترهای فهرستی حداکثر ۱۲ مقدار، متن آزاد حداکثر ۱۲۰ کاراکتر)؛ مقدارهای ناشناخته حذف و پیشفرض اعمال میشود. `parseQueryToFilters`، `serializeFiltersToQuery` و `buildSearchHref` رفتوبرگشتپذیرند و زبان عمداً **جزئی از** وضعیت سریالیشده نیست (همان کوئری هم زیر `/en/search` کار میکند و هم `/fa/search`).
- SQL: `src/server/repositories/recipe-search.repository.ts`. فقط دستور پختهای منتشرشده و حذفنشده؛ `escapeLikeTerm` کاراکترهای `%`/`_`/`\` را فرار میدهد؛ همهٔ مقدارها پارامتر پیوندیاند؛ `ORDER BY` از `SEARCH_ORDER_BY` و بر اساس کلید انتخاب میشود (`relevance`، `newest`، `rating`، `time`، `popularity`).
- جستوجوی دوزبانه در خود کوئری تعبیه شده است: عبارت آزاد و نام مادهٔ اولیه هم با `name_en` **و** `name_fa` و هم با هر دو توضیح مقایسه میشود؛ پس عبارتی که به هر یک از دو زبان تایپ شود، به همان دستور پختها میرسد، مستقل از زبان فعال. برای مواد اولیه از زیرکوئری `EXISTS` روی `ingredients` (`name_en`/`name_fa`) استفاده میشود.
- فیلترها: کشور و دستهبندی با `slug`، سختی با مقدار مجاز، پرچمهای `diet` با `json_each(dietary_flags)` (همهٔ پرچمهای درخواستی باید موجود باشند)، آلرژنهای `exclude` با `NOT EXISTS json_each(allergens)`، بازههای عددی آمادهسازی/پخت/کل/سرو/امتیاز/محبوبیت و `premium=free|premium` که به `is_premium` نگاشت میشود.
- اتصال صفحه: `src/server/domain/search/search-page.ts`، `pagination.ts`، `empty-state.ts`؛ رابط کاربری در `src/app/[locale]/search/page.tsx` با `src/components/search/FilterPanel.tsx`، `SearchPagination.tsx` و `src/components/discovery/{RecipeCard,EmptyState,Pagination,DiscoveryShell}.tsx`. جریان اصلی بدون JavaScript هم کار میکند (فرم GET و رندر سمت سرور).

## ۳. دستور پختها

- ردیف اصلی: جدول `recipes` در `0002_recipes.sql` — عنوانهای `name_en`/`name_fa`، توضیح، `cultural_background_*`، `country_id`/`region_id`/`category_id`، `status` (همان ۸ وضعیت گردشکار ارسالها)، `difficulty`، دقیقههای آمادهسازی/پخت/کل، `servings` + `serving_unit`، `nutrition` و `dietary_flags` و `allergens` بهصورت JSON، `image_url`، `source_url`/`source_attribution`، `is_premium`/`is_featured`/`is_seasonal`/`season`، `popularity_score`، میانگینهای ذخیرهشدهٔ `food_rating_avg|count` و `tutorial_rating_avg|count`، `published_at` و حذف نرم با `deleted_at`.
- ترجمهها: `recipe_translations` با `locale`، `status` یکی از `draft | in_review | approved | rejected`، `translated_by`، `reviewed_by` و `reviewed_at` — ترجمهٔ تأییدشده جای ستونهای پایه در آن زبان را میگیرد.
- ویومدل: `buildRecipeViewModel` در `src/server/domain/recipes/view-model.ts` یک شیء فریز شدهٔ زبانآگاه برمیگرداند: `name` بومیسازیشده بههمراه `localizedNames`، مبدأ (کشور با پرچم، منطقه)، دستهبندی، توضیح، پیشینهٔ فرهنگی، زمانهای بومیسازی‌شده (`prepLabel`/`cookLabel`/`totalLabel`)، سختی، `baseServings`/`servings`/`scale`/ `servingsLabel`، `nutrition`، `dietaryFlags`، `allergens`، `tags`، `foodRating`، `tutorialRating`، `source`، `sourceAttribution`، `sourceUrl`، `lastReviewedAt` (بههمراه نسخهٔ قالببندیشده)، `imageUrl`، `isPremium`، `isFeatured`، `status` و `publishedAt`.
- تغذیه مبنای محاسبه دارد (`per_serving` بهصورت پیشفرض، یا `per_recipe` که بر تعداد سرو پایه تقسیم میشود) و برچسب دقت آن از `nutrition.accuracy.{estimated, calculated, verified}` رندر میشود — بدون دقت کاذب (PRD §5، §6).
- مقیاس تعداد سرو: `src/server/domain/recipes/ingredient-list.ts` — `normalizeServings` (۱ تا ۹۹)، `createIngredientListState`، `ingredientListReducer`، `selectIngredientLines`، `detectMeasurementSystem`، `canIncreaseServings`/`canDecreaseServings`. مقیاسدهی مقدار را در `servings / baseServings` ضرب و سپس تا گام گردکردن واحد گرد میکند؛ مقدارهای غیرعددی («بهاندازهٔ دلخواه») دستنخورده میمانند.
- متریک/امپریال با چگالی مخصوص هر مادهٔ اولیه: `src/server/domain/units/conversion.ts` (۱۰۱۲ خط). جدول اعلانی `CONVERSION_TABLE` (با `schemaVersion` ۱، واحدهای پایهٔ `ml`/`g`، گام گردکردن هر واحد، سیستمهای متریک/امپریال و نامهای مستعار) بههمراه `densitiesGPerMl` (آب ۱، شیر ۱٫۰۳، روغن ۰٫۹۲، آرد ۰٫۵۳، برنج ۰٫۷۸، شکر ۰٫۸۵، کره ۰٫۹۱۱، عسل ۱٫۴۲، نمک ۱٫۲) و `densityAliases` («all-purpose flour» → `flour`). تابع `convertQuantity` نتیجهٔ تفکیکشده برمیگرداند: `ok: true` با `quantity` (گردشده)، `exact`، `unit`، `approximate` (فقط وقتی بین حجم و جرم جابهجایی رخ دهد) و `density` استفادهشده؛ و در حالت خطا دلایل نوعدار `INVALID_QUANTITY`، `UNKNOWN_UNIT`، `INVALID_DENSITY`، `DENSITY_REQUIRED`، `NON_CONVERTIBLE`، `INVALID_SYSTEM`. واحدهای شمارشی (`piece`، `clove`، `slice`، `can` و …) و آیتمهای بدون واحد هرگز به جرم/حجم تبدیل نمیشوند. توابع `scaleQuantity`، `roundQuantity`، `getUnitLabel` (بومیسازی‌شده)، `normalizeUnit` و `getIngredientDensity` هم موجودند — مادهٔ غیرقابلتبدیل دلیل را برمیگرداند، نه عدد حدسی.
- مرحلهها: هر ردیف `steps` با `instruction_en/fa`، `duration_minutes`، `tip_en/fa`، `safety_note_en/fa` و `image_url`؛ `RecipeStepView` همهٔ اینها را بههمراه برچسب زمان بومیسازی‌شده ارائه میدهد.
- مسیر صفحهٔ جزئیات: `detail-page.ts` (سازندهٔ از نوع `loadRecipeDetail`، `MAX_RECIPE_DETAIL_SERVINGS = 99`، `parseServingsQuery`، `parseUnitSystemQuery`)، `detail-render.ts`، `detail-strings.ts`، ریپازیتوری `src/server/repositories/recipe-detail.repository.ts`، صفحهٔ `src/app/[locale]/recipes/[slug]/page.tsx` و کامپوننت مواد اولیه در `src/components/recipes/IngredientList.tsx`.
- متنهای ایمنی غذایی در سطح پلتفرم (`food_safety_content` در `0008` با دستهبندیهای `general | allergen | storage | temperature | hygiene | equipment`) متن قابل استفادهٔ مجدد است، نه فیلدهای ساختیافتهٔ هر دستور پخت. فهرست تجهیزات و بلوکهای نگهداری/جایگزین مخصوص هر دستور پخت (PRD §5) امروز بهصورت ستون مدل نشدهاند و بخش «دستور پختهای مرتبط» و «عکسهای کاربران» در صفحهٔ جزئیات وجود ندارد.

## ۴. آموزش گامبهگام و حالت پخت تعاملی

- مدل نشست: `src/server/domain/cooking/session.ts` — `createCookingSession`،
  `cookingSessionReducer`، `restoreCookingSession`؛ وضعیت `in_progress | completed`؛ تایمرها
  با وضعیت `running | paused | done` و `DEFAULT_TIMER_SECONDS = 60`؛ توابع کمکی
  `getStepTimerId`، `getStepTimer`، `clampStepIndex`، `canGoNext`، `canGoPrevious`،
  `getProgressPercent` و `formatTimerSeconds`. ردیوسر خالص است، پس بدون مرورگر تست میشود.
- پایدارسازی: `src/server/domain/cooking/persistence.ts` (`createCookingSessionStore`)
  نشست در جریان، تایمرها و ایندکس مرحله را برای هر دستور پخت ذخیره میکند تا پس از رفرش،
  آشپز از همانجا ادامه دهد.
- رندر: `src/server/domain/cooking/render.ts` (`renderCookingModeView`) و
  `src/server/domain/cooking/recipe.ts` (`loadCookingRecipe`)؛ متنها در
  `src/server/domain/cooking/strings.ts`.
- لایهٔ مرورگر: `src/components/cooking/CookingMode.tsx` (با `useReducer` و `useEffect`،
  بازیابی سازگار با hydration، تایمرها، ناوبری مرحلهها و چکلیست) و
  `public/scripts/cooking-mode.js` (کمکی توسعهٔ تدریجی که همان کلیدهای نشست را در
  `localStorage` نگه میدارد و میتواند کش آفلاین داراییهای پخت را درخواست کند). استایل در
  `public/styles/cooking-mode.css`.
- مسیر: `src/app/[locale]/cook/[recipeSlug]/page.tsx`.
- آفلاین: داراییهای پخت و صفحهٔ آفلاین در پیشکش سرویسورکر هستند —
  `src/server/pwa/precache.ts` (`COOKING_MODE_ASSETS`، `APP_SHELL_PATHS`،
  `OFFLINE_PAGE_PATH = '/offline.html'`).
- پیاده نشده: قفل بیدار ماندن صفحه و ناوبری صوتی/بدون دست (موارد اختیاری PRD §8).

## ۵. دفترچهٔ آشپزی شخصی

- جدولها (`0004_cookbook_shopping_history.sql`): `favorites`، `collections`،
  `collection_items`، `notes`، `cooking_history`.
- سطح HTTP: `src/app/api/cookbook/[[...segments]]/route.ts` دسترسی SQLite را باز میکند،
  کوکی `cookella_session` را میخواند و کار را به `handleCookbookRequest`
  (`src/server/domain/cookbook/routes.ts`) میسپارد. درخواست ناشناس پاسخ
  `401 UNAUTHORIZED` میگیرد. بخشهای مسیر (`parseCookbookPath`) اینها هستند:
  - `favorites`، `favorites/{recipeId}`
  - `collections`، `collections/{id}`، `collections/{id}/items`،
    `collections/{id}/items/{recipeId}`، `collections/{id}/order`
  - `notes`، `notes/{recipeId}`
  - `history`، `history/{entryId}`
  - `saved-ai` / `ai-recipes` (پیشنویسهای ذخیرهشدهٔ AI)
- ماژولهای منطق: `catalog.ts` (خلاصهٔ دستور پخت/کاتالوگ)، `sorting.ts`
  (`COOKBOOK_SORT_OPTIONS` و مقایسهٔ متنی قطعی)، `export.ts`
  (`EXPORT_FORMATS = ['json','markdown']`، `buildCookbookExport`،
  `renderCookbookExportJson`، `renderCookbookExportMarkdown`، نوع محتوا و نام فایل)،
  `print.ts` (`renderCookbookPrintView` با امنسازی HTML)، `surface.ts`
  (`buildUserCookbookDocument`، `buildCookbookOverview`)، `strings.ts` و `auth.ts`
  (تحلیل کوکی نشست و `requireCookbookUser`).
- ریپازیتوری: `src/server/repositories/cookbook.repository.ts`.
- علامتزدن «پخته شد» و مشاهدهٔ تاریخچه از طریق `cooking_history` انجام میشود.
- هنوز صفحهٔ رابط کاربری وجود ندارد (`/[locale]/cookbook` غایب است — بخش ۲۳).

## ۶. فهرست خرید

- جدولها (`0004`): `shopping_lists` (`user_id`، `title`، `source_type` ∈
  `manual | recipe | recipes | meal_plan`، `source_recipe_ids` بهصورت JSON،
  `servings_multiplier`، `status` ∈ `active | completed | archived`) و
  `shopping_list_items`.
- رفتار: `src/server/domain/shopping/routes.ts` (`handleShoppingRequest`) مسیرهایی مثل
  `POST /shopping/recipes` (ساخت از یک یا چند دستور پخت)، `POST /shopping/items`،
  `PATCH|DELETE /shopping/items/{id}`، `POST /shopping/clear-purchased` و `GET` با
  `?format=html` برای نمای چاپی را میپذیرد. آیتمها دستهبندی، مقدار/واحد، وضعیت
  `is_purchased` بههمراه `purchased_at` و شمارندهٔ پیشرفت دارند.
- مواد اولیهٔ تکراری فقط وقتی واحدهایشان سازگار باشد ادغام میشوند و `render.ts`
  (`formatShoppingItemQuantity`، `shoppingCategoryHeading`، `renderShoppingListView`)
  فهرست گروهبندیشدهٔ بومی را میسازد و در جایی که واحدها قابل ادغام نیستند، هشدار را حفظ
  میکند.
- دسترسی به داده: `src/server/repositories/shopping.repository.ts`؛ مسیر API:
  `src/app/api/shopping/[[...segments]]/route.ts`؛ متنها: `strings.ts`.
- «تکمیلشدن» فهرست یک تغییر `status` است، نه حذف.

## ۷. برنامهٔ غذایی

- `src/server/domain/meal-plans/plan.ts`: `MEAL_TYPES`، `parseMealPlanDate`،
  `countInclusiveDays`، `enumerateMealPlanDates`، `normalizeMealPlan`،
  `selectMealPlanEntries` و `aggregatePlanRecipeServings` با سقف
  `MAX_MEAL_PLAN_RANGE_DAYS = 366` و خطای نوعدار `MealPlanError`.
- `src/server/domain/meal-plans/shopping-list.ts`: `generateMealPlanShoppingList` (با نام
  جایگزین `buildMealPlanShoppingList`) از ورودیهای انتخابی برنامه، یک فهرست خرید یکپارچه
  میسازد و مقیاس را با تعداد سرو خانوار تنظیم میکند.
- برنامهها **سندهایی هستند که در کد جابهجا میشوند**، نه ردیف جدول: جدول `meal_plans`
  وجود ندارد. فهرست تولیدشده در `shopping_lists` با `source_type = 'meal_plan'` ذخیره
  میشود.
- برای برنامهٔ غذایی هنوز ریپازیتوری، مسیر API و صفحهای وجود ندارد.

## ۸. امتیاز، نظر و گزارش

- امتیاز غذا و آموزش جدا هستند (PRD §22): جدول `ratings` در `0003` دو ستون قابلتخلیه `food_rating` و `tutorial_rating` (هر کدام ۱ تا ۵)، `UNIQUE (recipe_id, user_id)` و یک CHECK دارد که دستکم یکی از دو مقدار باید پر باشد. میانگینها روی `recipes.food_rating_avg|count` و `tutorial_rating_avg|count` ذخیره میشوند.
- گردش گزارش عمومی در `reports` (`0003`) ذخیره میشود: `target_type` ∈ `recipe | review | comment | submission | user | collection`، `reason` ∈ `wrong_instructions | missing_ingredient | spam | abuse | copyright | safety | inaccurate_allergen | other`، `details` و `status` ∈ `open | reviewing | resolved | dismissed`.
- ردیفهای `reviews` ستونهای `dimension` ∈ `food | tutorial | general`، `rating`، `title` و `body` دارند.
- رکوردهای عملیاتی بازبینی: `src/server/repositories/review.repository.ts` صاحب جدولهای `recipe_reviews` (وضعیتهای `pending | published | hidden | removed`)، `cooking_success_reports` (نتیجه `success | partial | failed`)، `moderation_reports` (نوع هدف، دلایل، وضعیتهای `open | reviewing | resolved | dismissed`) و گزارشهای مشکل دستور پخت با دلایل `wrong_instructions | missing_ingredient` است. محدودیتها: عنوان ۱۲۰ کاراکتر، متن ۴۰۰۰، جزئیات گزارش ۲۰۰۰ و یادداشت موفقیت ۱۰۰۰. ریپازیتوری DDL ایدمپوتنت خودش را اجرا میکند (`REVIEWS_DDL`) تا جدولها روی دیتابیس قدیمی هم موجود باشند.
- همین فایل شمارش نتایج موفقیت پخت را به تفکیک دستور پخت تجمیع میکند.
- هیوریستیک ضدسوءاستفاده: `src/server/domain/security/spam.ts` — `SPAM_SIGNALS` (تحلیل لینک، شمارش واژه، تکرار)، `fingerprintContent` برای تشخیص تکرار، `evaluateSpamHeuristics`، `QUARANTINE_STATUSES` و `makeContentExcerpt` برای نمای مدیر.
- هنوز مسیر API یا صفحهای برای ثبت امتیاز و نظر وجود ندارد.

## ۹. اجتماعی

- بارهای اشتراکگذاری: `src/server/domain/social/share.ts` — `buildSharePayload`،
  `buildRecipeSharePayload`، `buildShareChannels` (لینک هر کانال)،
  `buildLocalizedShareUrl` و `SHARE_HASHTAGS = 'Cookella,cooking,recipe'`.
- لایک و نظر درختی: کلاس `SocialRepository` در
  `src/server/repositories/social.repository.ts` با جدولهایی که خودش میسازد
  (`social_likes`، `social_like_counts`، `social_comments`). هدف لایک `recipe | comment`
  است؛ هدف نظر `recipe | collection | submission`؛ `MAX_COMMENT_DEPTH = 1` (یک سطح پاسخ)،
  `MAX_COMMENT_LENGTH = 4000` و نقشهای `MODERATOR_ROLES` میتوانند پنهان یا حذف کنند.
  شمارشها در جدول شمارندهٔ غیرنرمال نگهداری میشود.
- هنوز مسیر API یا صفحهای وجود ندارد.

## ۱۰. ارسال دستور پخت، کمک AI و گردشکار تحریریه

- وضعیتهای گردشکار: `src/server/domain/workflow/publication-workflow.ts` —
  `SUBMISSION_WORKFLOW_STATES` (`draft`، `submitted`، `under_review`، `changes_requested`،
  `approved`، `published`، `rejected`، `archived`) با نقشهٔ انتقال صریح
  (`SUBMISSION_WORKFLOW_TRANSITIONS`)، تعریفهای قابل ویرایش
  (`DEFAULT_WORKFLOW_STATE_DEFINITIONS`، `createDefaultWorkflowStates`) و نگهبانهای
  `isCanonicalWorkflowTransition` / `isSubmissionWorkflowState`. همین مقدارها در CHECK روی
  `recipes.status` هم اعمال شدهاند.
- ابزار تحریریه: `src/server/domain/moderation/editorial-actions.ts` — `EDITORIAL_ACTIONS`
  شامل `assign_reviewer`، `request_changes`، `approve`، `reject`، `publish` و `archive` با
  خطاهای نوعدار تعارض/اعتبارسنجی/یافت‌نشد. صفها و مسیریابی در `moderation/routes.ts`
  (`handleModerationRequest`)، `moderation/report-queue.ts` و `report-routes.ts`؛
  ریپازیتوریها: `editorial.repository.ts`، `moderation.repository.ts`،
  `workflow.repository.ts` و `report.repository.ts`.
- سطح HTTP: `src/app/api/moderation/[[...segments]]/route.ts` (صف بازبینی و اقدامهای
  تحریریه، با مجوزدهی در `moderation/routes.ts`).
- کمک AI برای مشارکتکنندگان: `src/server/domain/submissions/ai-assist.ts` —
  `AI_ASSIST_PROVIDER = 'local-deterministic'` و `generateSubmissionSuggestions` (با نام
  جایگزین `analyzeSubmission`). این ماژول `SubmissionContent` (مواد اولیه، مرحلهها، زمانها،
  نکتهها، یادداشتهای ایمنی) را تحلیل میکند و **پیشنهاد** برمیگرداند، نه ویرایش: انواع
  هانک `wording`، `structure` (مثلاً `set step duration` و `move tip to safety`) و
  `missing-ingredient` / `add-ingredient`، هر کدام با شناسه، متن قبل/بعد و دلیل؛ بههمراه
  `fingerprintSubmission` برای تشخیص تکرار و `canonicalJson` برای هش پایدار.
- اصل «بدون تغییر خاموش در معنای آشپزی» (PRD §19) عمداً با طراحی تأمین شده است: هر پیشنهاد
  یک هانک است که انسان میپذیرد، هیچچیز در این ماژول محتوای ذخیرهشده را تغییر نمیدهد و
  پذیرش کار جریان ویراستار است، نه تحلیلگر.
- متن اعلان تحریریه: `buildEditorialNotificationCopy` و `notificationTypeForAction` در
  `src/server/domain/moderation/strings.ts` که از طریق ریپازیتوری اعلانها در جدول
  `notifications` نوشته میشود.

## ۱۱. امکانات AI (قطعی و آفلاین)

- واژگان قابلیت میان jobs و quotas مشترک است: `assistant`، `recipe_generation`،
  `substitution`، `meal_plan`، `image_recognition`.
- کارها: `src/server/domain/ai/jobs.ts` — کلاس `AiJobsService`؛ وضعیتهای
  `queued | running | success | failed`؛ سیاست تلاش مجدد با `DEFAULT_MAX_ATTEMPTS = 3`
  (`MAX_ATTEMPTS_LIMIT = 10` و قابل تنظیم با کلید پیکربندی `ai_default_max_attempts`)؛
  رکورد تلاشها؛ `computeInputHash` برای حذف تکرار و استفادهٔ مجدد از ورودی یکسان؛
  `estimateTokens` و `estimateCostMicros` با `DEFAULT_COST_RATES` (میکرو به ازای هر توکن
  ورودی/خروجی)؛ اصلاح تشخیص تصویر (`RecognitionCorrection` تا کاربر بتواند نتیجه را درست
  کند)؛ و رابط `AiGenerationProvider` که اجراکنندهٔ کار آن را صدا میزند.
- سهمیه و کنترل دسترسی: `src/server/domain/ai/quotas.ts` — `AiQuotaService`، دورههای
  `day | week | month | total`، `DEFAULT_FEATURE_QUOTAS` برای هر رده، نامهای مستعار،
  نگاشت `ENTITLEMENT_FEATURES` (مثلاً `assistant` → `ai_assistant` و `substitution` →
  `ingredient_substitution`)، کلید اصلی `ai_enabled`، کلیدهای هر قابلیت
  (`ai_assistant_enabled` و …)، `ai_premium_only_features` و تجمیع هزینه به تفکیک کاربر،
  قابلیت و دوره.
- واقعیت ارائهدهنده: تنها provider موجود `local-deterministic` است. هیچ کلاینت HTTP،
  SDK مدل، مدیریت کلید یا فراخوان شبکه در کد نیست. `AiGenerationProvider` دری است برای
  تزریق یک ارائهدهندهٔ واقعی در آینده — و امروز هیچ پیادهسازیای ندارد.
- هیچ مسیر API یا رابط کاربری برای امکانات AI وجود ندارد.

## ۱۲. حسابها و احراز هویت

- جدولها: `users`، `sessions`، `tokens`، `user_preferences`، `consents` (`0001`). ماژول auth اسکیمای خودش را هم میسازد (`auth_tokens`، `local_outbox`، `auth_sessions`) با `ensureAuthTokenSchema` در `src/server/domain/auth/tokens.ts`.
- رمز عبور: `src/server/domain/auth/passwords.ts` — `scrypt` در Node (`PASSWORD_HASH_SCHEME = 'scrypt'`)، پارامترهای کراندار (`SCRYPT_BOUNDS`، `DEFAULT_SCRYPT_PARAMS`)، `hashPassword`، `verifyPassword`، `parsePasswordHash` (رد کدگذاری نادرست/ناشناخته) و `needsRehash` برای ارتقای شفاف. حد پایین طول رمز (۸) در `accounts.ts` اعمال میشود.
- نشستها: `src/server/domain/auth/session.ts` — کوکی `cookella_session` با `Path=/`، `HttpOnly`، `SameSite=Lax` و `Secure` (انصراف صریح فقط برای HTTP محلی توسعه)، عمر پیشفرض ۳۰ روز (حداکثر ۳۶۶ روز)، توکن ۳۲ بایتی (۴۳ کاراکتر URL-safe) و خطاهای نوعدار برای نبودن/انقضا/ابطال/کاربر ناشناس، بههمراه توابع ابطال.
- بازیابی و تأیید: `src/server/domain/auth/tokens.ts` — هدفها (`TOKEN_PURPOSE`)، پیشفرضهای TTL، `issueToken`، `issueVerificationToken`، `issuePasswordRecoveryToken`، `consumeToken`/`consumeVerificationToken`، `completePasswordReset` و صندوق خروجی محلی برای ایمیلها (`local_outbox` و `listOutboxMessages`).
- پردازش درخواست: `handleAuthRequest` در `src/server/domain/auth/routes.ts` از ثبتنام، ورود، خروج و بازیابی پشتیبانی میکند، کدهای خطای نوعدار با وضعیت HTTP برمیگرداند و محدودیت نرخ و هدرها را اعمال میکند؛ مسیر در `src/app/api/auth/[[...segments]]/route.ts`؛ صفحهها در `/[locale]/{login,register,forgot-password}` با `src/components/auth/AuthForm.tsx` و `AuthShell.tsx`.
- محدودیت نرخ: `src/server/domain/security/rate-limit.ts` — نقطههای `login`، `registration`، `submission`، `comment` و `ai`؛ دو سطل برای هر نقطه (`client` بر اساس کلید مشتقشده از IP و `account` بر اساس هویت). پیشفرضها مثلاً برای ورود ۱۰ در ۶۰ ثانیه برای client و ۵ در ۳۰۰ ثانیه برای account، و برای ثبتنام ۵ در ۶۰۰ و ۳ در ۳۶۰۰. `RateLimitError` کد `429 RATE_LIMITED`، هدرهای `Retry-After`/سهمیه و بستهٔ `withRateLimit` را دارد.
- بررسی هرزنامه از `security/spam.ts` استفاده میکند (هیوریستیک لینک/واژه و اثرانگشت محتوا).
- پیاده نشده: ارسال واقعی ایمیل (فقط صندوق خروجی محلی)، OAuth، ورود دومرحلهای و صفحههای تأیید ایمیل.

## ۱۳. ترجیحات و شخصیسازی

- `src/server/domain/preferences/preferences-service.ts` — فیلدهای ذخیرهشده برای هر کاربر:
  `preferred_language` (`en|fa`)، `measurement_units` (`metric|imperial`)،
  `dietary_preferences`، `allergens_excluded`، `skill_level`
  (`beginner|intermediate|advanced`)، `favourite_cuisines`، `preferred_duration_minutes`
  (حداکثر ۲۴ ساعت)، `notification_preferences` (حداکثر ۳۰ کلید) و `marketing_consent`.
- رضایت (consent) شهروند درجهیک است: ردیفهای `consents` تاریخ اعطا/لغو را نگه میدارند.
  نخستین ذخیره (یا ذخیره پس از لغو) به `privacyNoticeAccepted === true` نیاز دارد، وگرنه
  `ConsentRequiredError` پرتاب میشود. `DEFAULT_POLICY_VERSION = '1'`.
- سقف اعتبارسنجی: حداکثر ۵۰ آیتم فهرستی با حداکثر ۸۰ کاراکتر هر کدام؛ `getPreferences`
  عکس فوری تنظیمات را بههمراه رضایتهای فعال و تاریخچهٔ رضایت برمیگرداند.
- مصرفکنندهٔ امروزی فقط خواندنی است: هیچ رابط کاربری یا مسیر تنظیماتی وجود ندارد.

## ۱۴. صورتلحساب، کد تخفیف و دسترسیها

- جدولها (`0005_billing_entitlements.sql`): `plans` (رده `free|premium`، فهرست `features` بهصورت JSON، `trial_days`)، `plan_prices`، `subscriptions`، `coupons`، `invoices`، `coupon_usage` و `entitlements`؛ ریپازیتوری `subscription_events` و پیکربندی صورتلحساب را هم فراهم میکند.
- `src/server/domain/billing/entitlements.ts` — کلاس `EntitlementService` دسترسی مؤثر را از `plan`، یا بازنویسی مخصوص کاربر، یا پیشفرض حل میکند؛ تصمیمهای دسترسی AI دلیل دارند و مرجع دستور پخت ویژه با عکس فوری حلشده بررسی میشود.
- پرداخت عمداً آفلاین است: `src/server/domain/billing/payment-provider.ts` رابط `PaymentProvider` (`charge`، `refund`) و `LocalPaymentProvider` را تعریف میکند که شناسههای مرجع محلی برمیگرداند و هیچ تماس شبکهای ندارد. هیچ ادعایی دربارهٔ انطباق مالیاتی/صورتحساب نمیشود.
- کد تخفیف: `src/server/domain/coupons/service.ts` — `CouponService`، `computeDiscount` و `COUPON_REJECTION_REASONS`؛ ردیفهای مصرف در `coupon_usage`.
- پول: `src/server/domain/billing/currency.ts` — `normalizeCurrency`، `formatMoney`، `convertFromBase`، `DEFAULT_BASE_CURRENCY = 'USD'` و `DEFAULT_EXCHANGE_RATES`.
- ریپازیتوری: `src/server/repositories/billing.repository.ts` (`addBillingInterval` و دسترسی به plan/price/subscription/invoice). پلنهای اولیه از `scripts/seed.ts` میآیند.
- هیچ صفحه، مسیر API یا یکپارچهسازی درگاه پرداخت وجود ندارد.

## ۱۵. اعلانها

- `notification.repository.ts` — جدول `notifications` با انواع
  `account_verification`، `password_recovery`، `subscription`، `submission_status`،
  `moderation_outcome`، `comment`، `follow`، `system` و `digest`؛ کانالهای `in_app` و
  `email`؛ توابع `createNotification`، `getNotificationById`، `listNotifications` (فیلتر +
  خوانده‌نشده) و `markNotificationRead`. ریپازیتوری جدول خودش را تضمین میکند.
- صف ایمیل از جدول `outbox` در `0007` استفاده میکند (`channel`، `recipient`، `template`،
  `payload`، `status` ∈ `pending|processing|sent|failed|canceled`، `attempts`،
  `scheduled_at`، `sent_at`). هنوز هیچ worker انتقالی وجود ندارد.
- تنظیمات پیشفرض اعلان در `user_preferences.notification_preferences` است.
- هیچ مسیر API یا صفحهای وجود ندارد.

## ۱۶. پیکربندی مدیریت و مجوزها

- `src/server/domain/admin/permissions.ts` — نقشها: `user`، `creator`، `support`،
  `translator`، `moderator`، `editor`، `content_admin`، `creator_manager`، `super_admin`؛
  مجوزها: `config.read`، `config.write`، `homepage.read`، `homepage.write`، `seo.read`،
  `seo.write`، `workflow.read`، `workflow.write` و `audit.read`؛ بههمراه ماتریس فریز
  نقش→مجوز، `hasAdminPermission`، `permissionsForRole`، `assertAdminPermission` و
  `AdminAuthorizationError`.
- ذخیرهٔ پیکربندی: `admin-config.repository.ts` روی جدول `config` (کلیدهای AI، پیشفرض
  سهمیهها، بازنویسی گردشکار، ماژولهای صفحهٔ اصلی و فرادادهٔ SEO) — هر فراخوان تغییردهنده
  یک `AdminActor` میگیرد تا `actor_id` در `audit_log` ثبت شود.
- ابزار ویرایش صفحهٔ اصلی و SEO: `homepage.repository.ts`، `seo.repository.ts`،
  `workflow.repository.ts`، `audit.repository.ts` و `creator.repository.ts`.
- نقشها و ماتریس مجوز فقط بهصورت کد وجود دارند؛ نه رابط مدیریتی هست و نه مسیر API مدیریت.

## ۱۷. حسابرسی و تحلیل

- `audit.repository.ts` — `appendAuditLog`، `listAuditLog` و `ensureAuditLogTable`؛ جدول
  `audit_log` در `0007` بازیگر، عمل، موجودیت، بار قبل/بعد، IP و زمان را برای تغییرات
  مدیریتی ثبت میکند.
- جدول `analytics_events` در `0007` وجود دارد اما در `src/` هیچ خواننده یا نویسندهای ندارد
  — این یک جدول رزروشده است، نه یک خط لولهٔ فعال تحلیل.

## ۱۸. سئو

- فراداده: `src/server/domain/seo/metadata.ts` — `SEO_SITE_NAME`، سقف ۱۶۰ کاراکتر برای
  توضیح، نقشهٔ زبان Open Graph، `SEO_PAGE_TYPES`، `cleanSeoText`، `truncateSeoText`،
  `normalizeSiteBaseUrl`، `resolveSeoImageUrl`، `buildHreflangAlternates` (جایگزین هر زبان
  بههمراه `x-default`)، `buildPageMetadata` و `renderHeadTags`.
- دادهٔ ساختیافته: `seo/jsonld.ts` — `buildRecipeJsonLd` (نوع `Recipe` در Schema.org،
  `formatIsoDuration`، `formatRecipeYield` و نگاشت مواد مغذی)، `serializeJsonLd` و
  `renderJsonLdScript`. این ماژول عمداً هیچ ویژگی ویدیویی تولید نمیکند.
- نقشهٔ سایت: `seo/sitemap.ts` — `SITEMAP_FILE_NAME = 'sitemap.xml'`، مسیرهای ثابت
  (`PUBLIC_STATIC_ROUTES`)، گروههای پویا برای دستور پخت، دستهبندی، کشور، منطقه، تگ و
  کالکشن (`DYNAMIC_ROUTE_GROUPS` با `changefreq`/`priority`)، `buildSitemapEntries`،
  `renderSitemapXml`، `escapeXml`، `buildSitemapUrl` و جایگزینهای hreflang از نوع xhtml.
- رباتها: `seo/robots.ts` — `buildRobotsTxt`، `PRIVATE_ROUTE_PREFIXES` شامل `admin`،
  `account`، `cookbook` و `shopping` (مسدود) و ارجاع به نقشهٔ سایت.
- بازنویسیها: جدول `seo_metadata` (`0008`) برای هر موجودیت و هر زبان `title`،
  `description`، `canonical_path`، `keywords`، فیلدهای Open Graph و `noindex` را نگه
  میدارد؛ `seo.repository.ts` آن را میخواند و مینویسد.
- شکاف تحویل: مسیرهای Next برای `sitemap.ts` و `robots.ts` و همچنین یک `metadataBase`/
  root layout وجود ندارند — فقط سازندههای خالص هستند.

## ۱۹. PWA و آفلاین

- مانیفستها: `src/server/pwa/manifest.ts` — `buildWebManifest`، `buildAllWebManifests`، `serializeWebManifest` و `getManifestFileName`؛ نام برنامه، رنگ تم `#c2410c`، پسزمینه `#fff7ed`، `display: standalone`، `scope: /` و مجموعهٔ آیکون (`/icons/apple-touch-icon.png`، `icon-192`، `icon-512`، `icon-maskable-512`). خروجی: `public/manifest.webmanifest`، `manifest.en.webmanifest` و `manifest.fa.webmanifest`.
- سرویسورکر: با `scripts/build-pwa.mjs` از `src/server/pwa/service-worker.ts` به `public/sw.js` تولید میشود؛ فرادادهٔ ساخت در `public/pwa-build.json` (`cacheVersion`، `cachePrefix`، `precacheUrls`، `offlineUrl`). سرویسورکر نام کش نسخهدار دارد (مثلاً `cookella-v270736fb9343`) و چهار کش (shell، recipes، cooking، runtime)؛ در فعالسازی کشهای کهنه را حذف میکند و `/`، `/en`، `/fa`، آیکونها، مانیفستها، `/offline.html` و داراییهای پخت را پیشکش میکند و برای صفحههای دستور پخت و دادهٔ API آن (با الگوهای `RECIPE_PAGE_PATTERN` و `RECIPE_DATA_PATTERN`) راهبرد network-first با کش اجرا میکند.
- تعریفهای پیشکش: `src/server/pwa/precache.ts` (`DEFAULT_PRECACHE_ENTRIES`، `buildPrecacheList`، `normalizePrecachePath` و بررسی هممبدأ بودن) و `src/server/pwa/offline-storage.ts` (`createOfflineStorage`، پیشوند اسکیما `cookella.offline.v1` و حافظهٔ جایگزین برای تست).
- تذکر: فهرست پیشکش شامل `/en` و `/fa` است که هنوز صفحهای ندارند (بخش ۲۳)؛ پس تا زمانی که صفحهٔ اصلی بومیسازیشده ساخته نشود، مرحلهٔ نصب این ورودیها را از دست میدهد.
- اعلانهای push و درخواست رضایت آن وجود ندارد.

## ۲۰. کنترلهای امنیتی

- احراز هویت و مجوز: هش رمز با scrypt، توکن نشست مبهم، ابطال نشست، حل کاربر در هر درخواست
  در آداپتورهای cookbook/moderation/shopping/uploads و پاسخ `401` برای دسترسی ناشناس.
- SQL: همهٔ کوئریها پارامتریاند؛ `ORDER BY` و نام جدولها از نقشههای ثابت میآیند؛ ورودی
  `LIKE` فرار داده میشود؛ فیلترهای فهرستی از طریق `json_each` پیوند میخورند.
- محدودیت نرخ: بخش ۱۲ (`client` + `account`، پاسخ `429` با هدرهای تلاش مجدد).
- آپلود: `src/server/domain/security/uploads.ts` — حداکثر ۵ مگابایت (`MAX_UPLOAD_BYTES`)،
  ۸ مگابایت برای ورودی تشخیص، `ALLOWED_IMAGE_MIME_TYPES`، تعریفهای `IMAGE_TYPE_DEFINITIONS`
  با امضای بایت جادویی و `detectImageMimeType` (تشخیص محتوا، نه فقط نوع اعلامشده)،
  `sanitizeFilename`، `validateUpload`، فهرست مجاز `UPLOAD_KINDS` (`general`، `review_photo`،
  `cooking_result_photo`، `ai_recognition_input`، `recipe_image`، `submission_image`،
  `profile_avatar`) و هدفهای پیوست عکس (`review`، `cooking_result`، `ai_recognition`).
  ذخیره در `./data/uploads` و ارائه از `/api/uploads/[...key]`
  (`src/app/api/uploads/[...key]/route.ts`، `upload.repository.ts`).
- بازبینی: وضعیتهای صف گزارش، اقدامهای تحریریه با بررسی نقش/مجوز، وضعیتهای قرنطینهٔ
  هرزنامه و سقف عمق نظر.
- پشتیبانگیری و بازیابی: `scripts/backup.ts` و `scripts/restore.ts` در `./data/backups`؛
  `scripts/db-migrate.mjs` مهاجرتها را ایدمپوتنت اعمال میکند.
- موجود نیست: توکن CSRF (اتکا به `SameSite=Lax`)، هدرهای CSP/امنیتی (فایل `next.config`
  وجود ندارد)، مدیریت اسرار و لاگ ساختیافته.

## ۲۱. خلاصهٔ مدل داده

هشت مهاجرت در `src/db/migrations/` که با `scripts/db-migrate.mjs` اعمال میشوند:

| مهاجرت | جدولها |
| --- | --- |
| `0001_core_identity_taxonomy.sql` | `users`، `sessions`، `tokens`، `user_preferences`، `consents`، `countries`، `regions`، `categories`، `tags` |
| `0002_recipes.sql` | `recipes`، `recipe_translations`، `ingredients`، `steps`، `recipe_tags` |
| `0003_ratings_reviews_reports.sql` | `ratings`، `reviews`، `reports`، `submissions` |
| `0004_cookbook_shopping_history.sql` | `favorites`، `collections`، `collection_items`، `notes`، `cooking_history`، `shopping_lists`، `shopping_list_items` |
| `0005_billing_entitlements.sql` | `plans`، `plan_prices`، `subscriptions`، `coupons`، `invoices`، `coupon_usage`، `entitlements` |
| `0006_ai_quotas_config.sql` | `ai_jobs`، `quotas`، `config` |
| `0007_notifications_audit_analytics.sql` | `notifications`، `outbox`، `audit_log`، `analytics_events` |
| `0008_cms_seo_versioning.sql` | `homepage_modules`، `seo_metadata`، `versions`، `corrections`، `food_safety_content` |

قواعد مشترک: جفت ستونهای دوزبانهٔ `*_en`/`*_fa` (بدون join ترجمه در حالت معمول)، وضعیت
های محدودشده با `CHECK`، زمانهای ISO-8601 به وقت UTC با پیشفرض
`strftime('%Y-%m-%dT%H:%M:%fZ','now')`، آرایهها/شیءهای JSON در `TEXT` (`dietary_flags`،
`allergens`، `nutrition`، `config`)، حذف نرم با `deleted_at` در جدولهای محتوا و میانگین
های امتیاز/محبوبیت ذخیرهشده روی `recipes`.

ریپازیتوریها DDL ایدمپوتنت `CREATE TABLE IF NOT EXISTS` را برای جدولهای خودشان هم اجرا
میکنند (`recipe_reviews`، `cooking_success_reports`، `moderation_reports`، `social_likes`،
`social_like_counts`، `social_comments`، `notifications`، `audit_log` و جدولهای
توکن/نشست/صندوق خروجی auth). این یک تور ایمنی است، نه اسکیمای دوم — مهاجرتها همچنان
منبع حقیقتاند.

## ۲۲. خارج از دامنه

- **ویدیوهای آشپزی تولیدشده با AI** (PRD §9) به تعویق افتاده است. نه جدول ویدیو داریم، نه
  پخشکننده، نه پرچم تولید: `AI_JOB_FEATURES` هیچ نوع ویدیویی ندارد، سازندهٔ JSON-LD سئو
  عمداً ویژگی ویدیویی تولید نمیکند و در `src/` هیچ جدول، ستون، مسیر یا نوع کاری برای ویدیو نیست (تنها اشارهها، کامنتهایی هستند که میگویند ویدیو تولید نمیشود).
- درآمدزایی سازندگان، جایگاههای همکاری/تبلیغات، اپلیکیشن موبایل بومی، ناوبری صوتی و
  یکپارچهسازی فروشگاهها هم ساخته نشدهاند؛ اینها آیتمهای نقشهراهاند، نه قابلیتهای نیمهکاره.

## ۲۳. وضعیت فعلی تحویل و شکافهای شناختهشده

بر پایهٔ بررسی همین درخت کد:

- **تستها:** ۶۵ فایل تست، ۷۱۵ تست، ۷۱۴ موفق، ۱ ناموفق. تست ناموفق مربوط به نبودن `public/icons/icon-192.png` در PR منتشرشده است، چون انتشاردهنده فقط فایلهای متنی را ارسال میکند (`public/icons/` در این checkout در git نیست، پس فایل محلی هست ولی در مخزن ثبت نشده).
- **`npx next build` شکست میخورد:** فایل `src/app/layout.tsx` وجود ندارد و Next برای همهٔ مسیرهای صفحه پیام «doesn't have a root layout» میدهد. هیچ صفحهای build یا سرو نمیشود.
- **`npx tsc --noEmit` تعداد ۲۷۰ خطا گزارش میکند:** سیمکشی تایپهای Node (TS2591)، حلنشدن `next/navigation` و `next/headers` (TS2307) و خطاهای باریکسازی union (TS2339).
- **`npm run build` اپلیکیشن را build نمیکند:** این دستور `scripts/build-pwa.mjs` را اجرا میکند که فقط داراییهای PWA (`public/sw.js`، مانیفستها، `pwa-build.json`) را بازتولید میکند. هیچ مرحلهٔ `next build` و هیچ `next.config` وجود ندارد.
- **`npm start` یک استاب است:** `src/index.ts` هنوز همان ماژول `greet()` اسکلت است.
- **مسیرهای غایب:** صفحهٔ اصلی `/[locale]` (فقط صفحهٔ ریدایرکت ریشه وجود دارد)، `src/app/sitemap.ts`، `src/app/robots.ts` و صفحههای رابط کاربری برای cookbook، shopping، meal-plans، profile، submissions، moderation و admin.
- **داراییهای build ثبتشده در git:** ۱۹۴ فایل `.npm/_cacache` در PR کامیت شدهاند.
- **مرزهای کلاینت:** `AuthForm`، `IngredientList` و `CookingMode` در HEAD (`c17b04e`) در خط اول `'use client'` دارند و از هوکهای React پشت آن استفاده میکنند؛ اما build به دلیل نبودن root layout هرگز به آنها نمیرسد. بعد از اضافه شدن layout این مورد را دوباره بررسی کنید، چون یادداشتهای بازبینی قبلی این دستورالعملها را ثبت نکرده بودند.
- **تستها لایهٔ دامنه را میآزمایند:** ۷۱۵ تست، ماژولهای خالص، ریپازیتوریها و هندلرهای مسیر را با `node --test` اجرا میکنند و صفحهای رندر نمیکنند؛ به همین دلیل سبز هستند در حالی که build اپلیکیشن شکسته است.

سطحهایی که فقط ماژول دامنه و/یا هندلر API دارند (بدون صفحهٔ رابط کاربری):

| سطح | آنچه هست | آنچه نیست |
| --- | --- | --- |
| دفترچهٔ آشپزی (علاقهمندی، کالکشن، یادداشت، تاریخچه، خروجی، چاپ) | دامنه + `/api/cookbook/[[...segments]]` + ریپازیتوری | صفحهٔ `/[locale]/cookbook` |
| فهرست خرید | دامنه + `/api/shopping/[[...segments]]` + ریپازیتوری | صفحهٔ `/[locale]/shopping` |
| برنامهٔ غذایی | فقط دامنه | ریپازیتوری، مسیر، صفحه |
| امتیاز، نظر، گزارش موفقیت پخت | ریپازیتوری + هیوریستیک هرزنامه | مسیر، صفحه |
| اجتماعی (لایک، نظر، اشتراکگذاری) | ریپازیتوری + سازندهٔ بار اشتراک | مسیر، صفحه |
| ارسال دستور پخت (سمت کاربر) | گردشکار + کمک AI + اقدامهای تحریریه | رابط مشارکتکننده، مسیر ارسال |
| بازبینی/صف تحریریه | دامنه + `/api/moderation/[[...segments]]` | رابط مدیر |
| دستیار AI، تولید، جایگزین، تشخیص | jobs، quotas، محاسبهٔ هزینه | هر provider، مسیر یا رابط |
| صورتلحساب، کد تخفیف، دسترسیها | دامنه + ریپازیتوری + پلنهای seed | صفحهٔ پلن/کد تخفیف، فعالسازی پرداخت |
| اعلانها | ریپازیتوری + جدول outbox | خواننده/انتقال، رابط، مسیر |
| پیکربندی مدیریت، ویرایش صفحهٔ اصلی/سئو، audit | ریپازیتوری + ماتریس RBAC | رابط مدیریت، مسیر مدیریت |
| sitemap/robots | سازندههای خالص XML/txt | فایلهای `sitemap.ts` / `robots.ts` در Next |
| ماژولهای صفحهٔ اصلی | اسمبل + رتبهبندی + ریپازیتوری | صفحهٔ index در `/[locale]` |
| جستوجو، کشف، جزئیات دستور پخت، حالت پخت، احراز هویت | دامنه، ریپازیتوری و صفحهٔ کامل | root layout، رفع خطاهای تایپ/build، ثبت آیکونها در git |
