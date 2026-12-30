/**
 * Money formatting and static-rate conversion for billing (PRD sections 14, 27).
 *
 * Formatting is delegated entirely to `Intl.NumberFormat`: currency symbols,
 * digit shapes, grouping separators and minor-unit precision (for example IRR
 * and JPY have zero decimal places) all come from ICU data rather than from
 * hard-coded tables. Amounts are always handled as integer minor units of the
 * currency, matching the `*_cents` columns in SQLite.
 */
import { BillingError } from './errors.ts';

/** Three-letter ISO 4217 style currency code. */
export type CurrencyCode = string;

const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/** Uppercases and validates a three-letter currency code. */
export function normalizeCurrency(value: unknown): CurrencyCode {
  if (typeof value !== 'string') {
    throw new BillingError('INVALID_CURRENCY', 'Currency must be a three-letter code.');
  }
  const code = value.trim().toUpperCase();
  if (!CURRENCY_PATTERN.test(code)) {
    throw new BillingError('INVALID_CURRENCY', `Invalid currency code: ${String(value)}`);
  }
  return code;
}

/** Maps the product's short locale codes to an Intl locale identifier. */
export function intlLocale(locale: string | null | undefined): string {
  switch (locale) {
    case undefined:
    case null:
    case '':
    case 'en':
      return 'en-US';
    case 'fa':
      return 'fa-IR';
    default:
      return locale;
  }
}

/**
 * Number of fractional digits a currency uses, as reported by Intl itself.
 * This is what tells 590000000 IRR cents apart from 999 USD cents.
 */
export function currencyFractionDigits(currency: string): number {
  const code = normalizeCurrency(currency);
  const resolved = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: code,
  }).resolvedOptions();
  const digits = resolved.maximumFractionDigits;
  return typeof digits === 'number' && Number.isFinite(digits) ? digits : 2;
}

/**
 * Formats an integer minor-unit amount using `Intl.NumberFormat` only.
 * `locale` accepts the product codes `en` / `fa` or any BCP 47 tag.
 */
export function formatMoney(
  amountMinor: number,
  currency: string,
  locale: string | null = 'en',
): string {
  if (typeof amountMinor !== 'number' || !Number.isFinite(amountMinor)) {
    throw new BillingError('INVALID_INPUT', 'Money amount must be a finite number.');
  }
  const code = normalizeCurrency(currency);
  const digits = currencyFractionDigits(code);
  const formatter = new Intl.NumberFormat(intlLocale(locale), {
    style: 'currency',
    currency: code,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return formatter.format(amountMinor / 10 ** digits);
}

/**
 * Converts a minor-unit amount from the configured base currency into
 * `targetCurrency` using the supplied static rate table. Returns an integer
 * amount in the target currency's minor units.
 */
export function convertFromBase(
  amountMinor: number,
  baseCurrency: string,
  targetCurrency: string,
  exchangeRates: Readonly<Record<string, number>>,
): number {
  if (!Number.isFinite(amountMinor)) {
    throw new BillingError('INVALID_INPUT', 'Money amount must be a finite number.');
  }
  const base = normalizeCurrency(baseCurrency);
  const target = normalizeCurrency(targetCurrency);
  if (base === target) return Math.round(amountMinor);

  const rate = exchangeRates[target];
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    throw new BillingError(
      'CURRENCY_NOT_SUPPORTED',
      `No static exchange rate from ${base} to ${target}.`,
    );
  }

  const baseDigits = currencyFractionDigits(base);
  const targetDigits = currencyFractionDigits(target);
  const targetMajor = (amountMinor / 10 ** baseDigits) * rate;
  return Math.round(targetMajor * 10 ** targetDigits);
}
