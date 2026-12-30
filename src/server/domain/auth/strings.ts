/**
 * Bilingual copy and error dictionary for the account surfaces and auth API
 * (PRD sections 11, 12, 13, 22.3-22.4 and 28).
 *
 * Every visible string on the login, registration and password-recovery pages
 * and every error returned by the auth route handlers comes from this
 * dictionary. `AUTH_ERROR_MESSAGE_KEYS` maps each stable machine-readable
 * error code to a message key, so clients can localize an error by key and
 * never parse an English sentence.
 *
 * Both locales (`en`, `fa`) define the exact same key set; tests assert the
 * parity. Persian strings are written in Persian script and English strings
 * never contain Persian text.
 */
import { resolveLocaleCode, type LocaleCode } from '../../i18n/locale.ts';

/** Stable machine-readable codes the auth API can return. */
export const AUTH_ERROR_CODES = [
  'VALIDATION_ERROR',
  'EMAIL_TAKEN',
  'INVALID_CREDENTIALS',
  'ACCOUNT_DISABLED',
  'RATE_LIMITED',
  'METHOD_NOT_ALLOWED',
  'NOT_FOUND',
  'INTERNAL_ERROR',
] as const;

export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

/** Every message key used by the account surfaces and auth API. */
export const AUTH_MESSAGE_KEYS = [
  // Navigation and shared chrome
  'auth.brand',
  'auth.navigation.primary',
  'auth.navigation.home',
  'auth.navigation.login',
  'auth.navigation.register',
  'auth.localeSwitch',
  'auth.skipLink',
  'auth.footer',

  // Login page
  'auth.login.title',
  'auth.login.subtitle',
  'auth.login.submit',
  'auth.login.noAccount',
  'auth.login.registerLink',
  'auth.login.forgotLink',
  'auth.login.success',

  // Registration page
  'auth.register.title',
  'auth.register.subtitle',
  'auth.register.submit',
  'auth.register.haveAccount',
  'auth.register.loginLink',
  'auth.register.success',
  'auth.register.termsNote',

  // Password recovery
  'auth.recovery.title',
  'auth.recovery.subtitle',
  'auth.recovery.submit',
  'auth.recovery.backToLogin',
  'auth.recovery.requested',
  'auth.recovery.sentHint',

  // Logout
  'auth.logout.title',
  'auth.logout.subtitle',
  'auth.logout.submit',
  'auth.logout.success',

  // Form fields
  'auth.fields.email',
  'auth.fields.emailPlaceholder',
  'auth.fields.password',
  'auth.fields.passwordPlaceholder',
  'auth.fields.passwordHint',
  'auth.fields.displayName',
  'auth.fields.displayNamePlaceholder',
  'auth.fields.language',
  'auth.fields.languageEn',
  'auth.fields.languageFa',
  'auth.fields.requiredLegend',

  // Shared status
  'auth.status.submitting',
  'auth.status.errorHeading',
  'auth.status.successHeading',

  // Error messages, one per error code
  'auth.error.validation',
  'auth.error.emailTaken',
  'auth.error.invalidCredentials',
  'auth.error.accountDisabled',
  'auth.error.rateLimited',
  'auth.error.methodNotAllowed',
  'auth.error.notFound',
  'auth.error.internal',

  // Field-level validation messages
  'auth.validation.bodyInvalid',
  'auth.validation.fieldRequired',
  'auth.validation.emailRequired',
  'auth.validation.emailInvalid',
  'auth.validation.emailTooLong',
  'auth.validation.passwordRequired',
  'auth.validation.passwordTooShort',
  'auth.validation.passwordTooLong',
  'auth.validation.displayNameRequired',
  'auth.validation.displayNameTooLong',
  'auth.validation.languageInvalid',
] as const;

export type AuthMessageKey = (typeof AUTH_MESSAGE_KEYS)[number];

/** Resolves a machine-readable error code to its dictionary key. */
export const AUTH_ERROR_MESSAGE_KEYS: Readonly<Record<AuthErrorCode, AuthMessageKey>> =
  Object.freeze({
    VALIDATION_ERROR: 'auth.error.validation',
    EMAIL_TAKEN: 'auth.error.emailTaken',
    INVALID_CREDENTIALS: 'auth.error.invalidCredentials',
    ACCOUNT_DISABLED: 'auth.error.accountDisabled',
    RATE_LIMITED: 'auth.error.rateLimited',
    METHOD_NOT_ALLOWED: 'auth.error.methodNotAllowed',
    NOT_FOUND: 'auth.error.notFound',
    INTERNAL_ERROR: 'auth.error.internal',
  });

export type AuthStrings = Readonly<Record<AuthMessageKey, string>>;

const EN: AuthStrings = Object.freeze({
  'auth.brand': 'Cookella',
  'auth.navigation.primary': 'Account navigation',
  'auth.navigation.home': 'Home',
  'auth.navigation.login': 'Log in',
  'auth.navigation.register': 'Create account',
  'auth.localeSwitch': 'Language',
  'auth.skipLink': 'Skip to main content',
  'auth.footer': 'Cookella — cooking education and food discovery.',

  'auth.login.title': 'Welcome back',
  'auth.login.subtitle': 'Log in to reach your cookbook, shopping lists and cooking history.',
  'auth.login.submit': 'Log in',
  'auth.login.noAccount': 'New to Cookella?',
  'auth.login.registerLink': 'Create an account',
  'auth.login.forgotLink': 'Forgot your password?',
  'auth.login.success': 'You are logged in.',

  'auth.register.title': 'Create your account',
  'auth.register.subtitle': 'Save recipes, plan meals and keep your own cookbook in one place.',
  'auth.register.submit': 'Create account',
  'auth.register.haveAccount': 'Already have an account?',
  'auth.register.loginLink': 'Log in',
  'auth.register.success': 'Your account was created.',
  'auth.register.termsNote': 'By creating an account you agree to use Cookella responsibly.',

  'auth.recovery.title': 'Reset your password',
  'auth.recovery.subtitle':
    'Enter the e-mail address for your account and we will send you a single-use recovery code.',
  'auth.recovery.submit': 'Send recovery code',
  'auth.recovery.backToLogin': 'Back to log in',
  'auth.recovery.requested':
    'If an account exists for that e-mail address, a recovery code is on its way.',
  'auth.recovery.sentHint':
    'The code expires after one hour and can be used only once.',

  'auth.logout.title': 'Log out',
  'auth.logout.subtitle': 'End this session on this device.',
  'auth.logout.submit': 'Log out',
  'auth.logout.success': 'You have been logged out.',

  'auth.fields.email': 'E-mail address',
  'auth.fields.emailPlaceholder': 'you@example.com',
  'auth.fields.password': 'Password',
  'auth.fields.passwordPlaceholder': 'Enter your password',
  'auth.fields.passwordHint': 'At least 8 characters.',
  'auth.fields.displayName': 'Display name',
  'auth.fields.displayNamePlaceholder': 'How your name appears',
  'auth.fields.language': 'Preferred language',
  'auth.fields.languageEn': 'English',
  'auth.fields.languageFa': 'فارسی',
  'auth.fields.requiredLegend': 'All fields are required unless marked optional.',

  'auth.status.submitting': 'Please wait…',
  'auth.status.errorHeading': 'Something went wrong',
  'auth.status.successHeading': 'Done',

  'auth.error.validation': 'Please check the information you entered.',
  'auth.error.emailTaken': 'An account with this e-mail address already exists.',
  'auth.error.invalidCredentials': 'The e-mail address or password is incorrect.',
  'auth.error.accountDisabled': 'This account is not active. Contact support for help.',
  'auth.error.rateLimited': 'Too many attempts. Please wait a moment and try again.',
  'auth.error.methodNotAllowed': 'This method is not allowed for this address.',
  'auth.error.notFound': 'The requested account action was not found.',
  'auth.error.internal': 'Something went wrong on our side. Please try again.',

  'auth.validation.bodyInvalid': 'The request body must be a JSON object.',
  'auth.validation.fieldRequired': 'This field is required.',
  'auth.validation.emailRequired': 'Enter your e-mail address.',
  'auth.validation.emailInvalid': 'Enter a valid e-mail address.',
  'auth.validation.emailTooLong': 'The e-mail address is too long.',
  'auth.validation.passwordRequired': 'Enter your password.',
  'auth.validation.passwordTooShort': 'Use at least 8 characters.',
  'auth.validation.passwordTooLong': 'The password is too long.',
  'auth.validation.displayNameRequired': 'Enter a display name.',
  'auth.validation.displayNameTooLong': 'The display name is too long.',
  'auth.validation.languageInvalid': 'Choose English or Persian.',
});

const FA: AuthStrings = Object.freeze({
  'auth.brand': 'کوکلا',
  'auth.navigation.primary': 'ناوبری حساب کاربری',
  'auth.navigation.home': 'خانه',
  'auth.navigation.login': 'ورود',
  'auth.navigation.register': 'ساخت حساب',
  'auth.localeSwitch': 'زبان',
  'auth.skipLink': 'رفتن به محتوای اصلی',
  'auth.footer': 'کوکلا — آموزش آشپزی و کشف غذا.',

  'auth.login.title': 'خوش آمدید',
  'auth.login.subtitle': 'وارد شوید تا به کتاب آشپزی، فهرست خرید و تاریخچه پخت خود دسترسی پیدا کنید.',
  'auth.login.submit': 'ورود',
  'auth.login.noAccount': 'تازه به کوکلا آمده‌اید؟',
  'auth.login.registerLink': 'ساخت حساب کاربری',
  'auth.login.forgotLink': 'رمز عبور را فراموش کرده‌اید؟',
  'auth.login.success': 'با موفقیت وارد شدید.',

  'auth.register.title': 'حساب کاربری بسازید',
  'auth.register.subtitle': 'دستور پخت‌ها را ذخیره کنید، برای وعده‌ها برنامه بریزید و کتاب آشپزی خود را یک‌جا داشته باشید.',
  'auth.register.submit': 'ساخت حساب',
  'auth.register.haveAccount': 'از قبل حساب دارید؟',
  'auth.register.loginLink': 'ورود',
  'auth.register.success': 'حساب کاربری شما ساخته شد.',
  'auth.register.termsNote': 'با ساخت حساب کاربری موافقت می‌کنید که از کوکلا مسئولانه استفاده کنید.',

  'auth.recovery.title': 'بازیابی رمز عبور',
  'auth.recovery.subtitle':
    'نشانی رایانامه حساب خود را وارد کنید تا کد بازیابی یک‌بارمصرف را برایتان بفرستیم.',
  'auth.recovery.submit': 'ارسال کد بازیابی',
  'auth.recovery.backToLogin': 'بازگشت به ورود',
  'auth.recovery.requested':
    'اگر حسابی با این نشانی رایانامه وجود داشته باشد، کد بازیابی در راه است.',
  'auth.recovery.sentHint':
    'این کد پس از یک ساعت منقضی می‌شود و تنها یک بار قابل استفاده است.',

  'auth.logout.title': 'خروج',
  'auth.logout.subtitle': 'پایان دادن به این نشست در این دستگاه.',
  'auth.logout.submit': 'خروج',
  'auth.logout.success': 'از حساب خود خارج شدید.',

  'auth.fields.email': 'نشانی رایانامه',
  'auth.fields.emailPlaceholder': 'you@example.com',
  'auth.fields.password': 'رمز عبور',
  'auth.fields.passwordPlaceholder': 'رمز عبور خود را وارد کنید',
  'auth.fields.passwordHint': 'دست‌کم ۸ نویسه.',
  'auth.fields.displayName': 'نام نمایشی',
  'auth.fields.displayNamePlaceholder': 'نام شما چگونه نمایش داده شود',
  'auth.fields.language': 'زبان ترجیحی',
  'auth.fields.languageEn': 'English',
  'auth.fields.languageFa': 'فارسی',
  'auth.fields.requiredLegend': 'همه فیلدها الزامی‌اند مگر آنکه اختیاری مشخص شده باشد.',

  'auth.status.submitting': 'لطفاً صبر کنید…',
  'auth.status.errorHeading': 'مشکلی پیش آمد',
  'auth.status.successHeading': 'انجام شد',

  'auth.error.validation': 'لطفاً اطلاعات واردشده را بررسی کنید.',
  'auth.error.emailTaken': 'حسابی با این نشانی رایانامه از قبل وجود دارد.',
  'auth.error.invalidCredentials': 'نشانی رایانامه یا رمز عبور نادرست است.',
  'auth.error.accountDisabled': 'این حساب فعال نیست. برای کمک با پشتیبانی تماس بگیرید.',
  'auth.error.rateLimited': 'تلاش‌های بیش از حد. لطفاً کمی صبر کنید و دوباره تلاش کنید.',
  'auth.error.methodNotAllowed': 'این روش برای این نشانی مجاز نیست.',
  'auth.error.notFound': 'اقدام حساب کاربری درخواستی پیدا نشد.',
  'auth.error.internal': 'در سمت ما مشکلی پیش آمد. لطفاً دوباره تلاش کنید.',

  'auth.validation.bodyInvalid': 'بدنه درخواست باید یک شیء JSON باشد.',
  'auth.validation.fieldRequired': 'این فیلد الزامی است.',
  'auth.validation.emailRequired': 'نشانی رایانامه خود را وارد کنید.',
  'auth.validation.emailInvalid': 'یک نشانی رایانامه معتبر وارد کنید.',
  'auth.validation.emailTooLong': 'نشانی رایانامه بیش از حد طولانی است.',
  'auth.validation.passwordRequired': 'رمز عبور خود را وارد کنید.',
  'auth.validation.passwordTooShort': 'دست‌کم از ۸ نویسه استفاده کنید.',
  'auth.validation.passwordTooLong': 'رمز عبور بیش از حد طولانی است.',
  'auth.validation.displayNameRequired': 'نام نمایشی خود را وارد کنید.',
  'auth.validation.displayNameTooLong': 'نام نمایشی بیش از حد طولانی است.',
  'auth.validation.languageInvalid': 'انگلیسی یا فارسی را انتخاب کنید.',
});

/** Dictionary for each supported locale. */
export const AUTH_STRINGS: Readonly<Record<LocaleCode, AuthStrings>> = Object.freeze({
  en: EN,
  fa: FA,
});

/** Returns the dictionary for locale input, falling back to English. */
export function getAuthStrings(locale: unknown): AuthStrings {
  return AUTH_STRINGS[resolveLocaleCode(locale)];
}

/** Returns true when `key` is a known auth message key. */
export function isAuthMessageKey(key: unknown): key is AuthMessageKey {
  return typeof key === 'string' && (AUTH_MESSAGE_KEYS as readonly string[]).includes(key);
}

/** Resolves an error code to its dictionary key. */
export function messageKeyForErrorCode(code: AuthErrorCode): AuthMessageKey {
  return AUTH_ERROR_MESSAGE_KEYS[code];
}

/**
 * Replaces `{name}` placeholders in a dictionary message. Unknown tokens are
 * left untouched so a missing variable never renders `undefined`.
 */
export function formatAuthMessage(
  template: string,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = values[name];
    return value === undefined ? match : String(value);
  });
}
