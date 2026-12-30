/**
 * Tests for currency display formatting and per-currency pricing
 * (src/server/domain/billing/currency.ts + price resolution in the billing
 * repository): formatting is derived from Intl only, and prices convert from
 * whichever base currency is configured.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { BillingError, isBillingError } from '../src/server/domain/billing/errors.ts';
import {
  convertFromBase,
  currencyFractionDigits,
  formatMoney,
  normalizeCurrency,
} from '../src/server/domain/billing/currency.ts';
import {
  BillingRepository,
} from '../src/server/repositories/billing.repository.ts';

/* -------------------------------------------------------------------------- */
/* Intl oracle helpers (independent of the implementation)                    */
/* -------------------------------------------------------------------------- */

function intlDigits(currency) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions()
    .maximumFractionDigits;
}

function intlFormat(amountMinor, currency, locale) {
  const digits = intlDigits(currency);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amountMinor / 10 ** digits);
}

function createPricingRepo() {
  const db = new DatabaseSync(':memory:');
  const repo = new BillingRepository(db, {
    now: () => new Date('2026-12-29T10:00:00.000Z'),
  });
  const insertPlan = db.prepare(
    `INSERT INTO plans (code, name_en, name_fa, tier, features, trial_days, is_active, sort_order)
     VALUES (?, ?, ?, ?, '[]', 0, 1, ?)`,
  );
  const freeId = Number(insertPlan.run('free', 'Free', 'رایگان', 'free', 1).lastInsertRowid);
  const monthlyId = Number(
    insertPlan.run('premium_monthly', 'Premium Monthly', 'ویژه ماهانه', 'premium', 2).lastInsertRowid,
  );
  const annualId = Number(
    insertPlan.run('premium_annual', 'Premium Annual', 'ویژه سالانه', 'premium', 3).lastInsertRowid,
  );
  const insertPrice = db.prepare(
    `INSERT INTO plan_prices (plan_id, currency, interval, amount_cents, country_code, is_active)
     VALUES (?, ?, ?, ?, ?, 1)`,
  );
  const prices = [
    [freeId, 'USD', 'monthly', 0, '*'],
    [freeId, 'USD', 'annual', 0, '*'],
    [monthlyId, 'USD', 'monthly', 999, '*'],
    [monthlyId, 'EUR', 'monthly', 899, '*'],
    [monthlyId, 'GBP', 'monthly', 799, '*'],
    [monthlyId, 'IRR', 'monthly', 590000000, 'IR'],
    [annualId, 'USD', 'annual', 9990, '*'],
    [annualId, 'EUR', 'annual', 8990, '*'],
    [annualId, 'GBP', 'annual', 7990, '*'],
    [annualId, 'IRR', 'annual', 5900000000, 'IR'],
  ];
  for (const row of prices) insertPrice.run(...row);

  repo.setConfigValue('base_currency', 'USD');
  repo.setConfigValue('default_currency', 'USD');
  repo.setConfigValue('supported_currencies', JSON.stringify(['USD', 'EUR', 'GBP', 'IRR']), 'json');
  repo.setConfigValue(
    'exchange_rates',
    JSON.stringify({ USD: 1, EUR: 0.9, GBP: 0.8, IRR: 59000000 }),
    'json',
  );
  return { db, repo, planIds: { freeId, monthlyId, annualId } };
}

function expectBillingError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof BillingError);
    assert.equal(isBillingError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

/* -------------------------------------------------------------------------- */
/* 1. Intl-only display formatting                                            */
/* -------------------------------------------------------------------------- */

test('formatMoney matches Intl.NumberFormat and differs per currency and locale', () => {
  // Minor-unit amounts for USD, EUR, GBP and IRR (the last is zero-decimal).
  const samples = [
    { currency: 'USD', amountMinor: 999, major: 9.99 },
    { currency: 'EUR', amountMinor: 899, major: 8.99 },
    { currency: 'GBP', amountMinor: 799, major: 7.99 },
    { currency: 'IRR', amountMinor: 590000000, major: 590000000 },
  ];

  const formatted = [];
  for (const sample of samples) {
    const expected = intlFormat(sample.amountMinor, sample.currency, 'en-US');
    const actual = formatMoney(sample.amountMinor, sample.currency, 'en');
    assert.equal(actual, expected, `${sample.currency} must be formatted by Intl`);
    assert.equal(currencyFractionDigits(sample.currency), intlDigits(sample.currency));
    assert.equal(actual, new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: sample.currency,
    }).format(sample.major));
    formatted.push(actual);
  }

  // Each currency has a visibly different representation.
  assert.equal(new Set(formatted).size, samples.length);
  assert.match(formatted[0], /\$9\.99/);
  assert.match(formatted[1], /€8\.99/);
  assert.match(formatted[2], /£7\.99/);
  assert.match(formatted[3], /IRR/);
  assert.match(formatted[3], /590,000,000/);
  assert.doesNotMatch(formatted[3], /\./);

  // Intl's own minor-unit data: IRR and JPY have no fractional digits.
  assert.equal(currencyFractionDigits('IRR'), 0);
  assert.equal(currencyFractionDigits('JPY'), 0);
  assert.equal(currencyFractionDigits('USD'), 2);
  assert.equal(currencyFractionDigits('USD'), intlDigits('USD'));

  // Locale changes the output: Persian uses fa-IR digits and separators.
  for (const sample of samples) {
    const fa = formatMoney(sample.amountMinor, sample.currency, 'fa');
    assert.equal(fa, intlFormat(sample.amountMinor, sample.currency, 'fa-IR'));
    assert.notEqual(fa, formatMoney(sample.amountMinor, sample.currency, 'en'));
  }
  const faUsd = formatMoney(999, 'USD', 'fa');
  const enUsd = formatMoney(999, 'USD', 'en');
  assert.match(faUsd, /[۰-۹]/);
  assert.match(faUsd, /۹/);
  assert.doesNotMatch(enUsd, /[۰-۹]/);

  // Lower-case currency codes are normalised; garbage codes are rejected.
  assert.equal(normalizeCurrency(' usd '), 'USD');
  assert.equal(formatMoney(999, 'usd', 'en'), formatMoney(999, 'USD', 'en'));
  expectBillingError(() => normalizeCurrency('US'), 'INVALID_CURRENCY');
  expectBillingError(() => normalizeCurrency('USDD'), 'INVALID_CURRENCY');
  expectBillingError(() => normalizeCurrency(null), 'INVALID_CURRENCY');
  expectBillingError(() => formatMoney(Number.NaN, 'USD', 'en'), 'INVALID_INPUT');
});

test('convertFromBase respects each currency minor-unit precision', () => {
  const rates = { USD: 1, EUR: 0.9, JPY: 160 };

  // 9.99 USD -> 8.99 EUR -> 899 minor units.
  assert.equal(convertFromBase(999, 'USD', 'EUR', rates), 899);
  assert.equal(convertFromBase(999, 'USD', 'USD', rates), 999);
  // 8.99 EUR -> 1438.4 JPY, rounded to 1438 whole yen (no fractional digits).
  assert.equal(convertFromBase(899, 'EUR', 'JPY', rates), 1438);
  // Zero stays zero in every currency.
  assert.equal(convertFromBase(0, 'USD', 'JPY', rates), 0);
  // Unknown rates are rejected.
  expectBillingError(() => convertFromBase(999, 'USD', 'CHF', rates), 'CURRENCY_NOT_SUPPORTED');
});

/* -------------------------------------------------------------------------- */
/* 2. Per-currency pricing and configurable base currency                     */
/* -------------------------------------------------------------------------- */

test('per-currency pricing uses stored prices, converts from the configured base currency and honors default_currency', (t) => {
  const { db, repo } = createPricingRepo();
  t.after(() => db.close());

  const config = repo.getBillingConfig();
  assert.equal(config.baseCurrency, 'USD');
  assert.equal(config.defaultCurrency, 'USD');
  assert.deepEqual([...config.supportedCurrencies], ['USD', 'EUR', 'GBP', 'IRR']);

  // Stored rows are returned directly for each currency.
  const usd = repo.resolvePlanPrice('premium_monthly');
  assert.equal(usd.currency, 'USD');
  assert.equal(usd.amountCents, 999);
  assert.equal(usd.source, 'plan_price');

  const eur = repo.resolvePlanPrice('premium_monthly', { currency: 'EUR' });
  assert.equal(eur.amountCents, 899);
  assert.equal(eur.source, 'plan_price');

  const gbp = repo.resolvePlanPrice('premium_monthly', { currency: 'GBP' });
  assert.equal(gbp.amountCents, 799);

  const irr = repo.resolvePlanPrice('premium_monthly', { currency: 'IRR' });
  assert.equal(irr.currency, 'IRR');
  assert.equal(irr.amountCents, 590000000);
  assert.equal(irr.source, 'plan_price');
  assert.equal(irr.countryCode, 'IR');

  // Display formatting differs per currency for the same plan.
  const displays = [usd, eur, gbp, irr].map((price) =>
    formatMoney(price.amountCents, price.currency, 'en'),
  );
  assert.deepEqual(displays, ['$9.99', '€8.99', '£7.99', 'IRR\u00a0590,000,000']);

  // A currency without a stored price is converted from the base currency
  // using the configured static rate: 9.99 USD * 1.35 = 13.4865 CAD -> 1349.
  repo.setConfigValue(
    'exchange_rates',
    JSON.stringify({ USD: 1, EUR: 0.9, GBP: 0.8, IRR: 59000000, CAD: 1.35 }),
    'json',
  );
  repo.setConfigValue('supported_currencies', JSON.stringify(['USD', 'EUR', 'GBP', 'IRR', 'CAD']), 'json');
  const cad = repo.resolvePlanPrice('premium_monthly', { currency: 'CAD', countryCode: 'CA' });
  assert.equal(cad.currency, 'CAD');
  assert.equal(cad.amountCents, 1349);
  assert.equal(cad.source, 'converted_base');
  assert.equal(cad.baseCurrency, 'USD');
  assert.equal(cad.exchangeRate, 1.35);

  // Free stays free in a converted currency.
  const freeEur = repo.resolvePlanPrice('free', { currency: 'EUR' });
  assert.equal(freeEur.amountCents, 0);
  assert.equal(freeEur.source, 'converted_base');

  // A currency with neither a price nor a rate is rejected.
  expectBillingError(
    () => repo.resolvePlanPrice('premium_monthly', { currency: 'CHF' }),
    'CURRENCY_NOT_SUPPORTED',
  );

  // Configuring default_currency changes what "no currency" resolves to.
  repo.setConfigValue('default_currency', 'GBP');
  const defaulted = repo.resolvePlanPrice('premium_annual');
  assert.equal(defaulted.currency, 'GBP');
  assert.equal(defaulted.interval, 'annual');
  assert.equal(defaulted.amountCents, 7990);
  assert.equal(defaulted.source, 'plan_price');

  // Reconfiguring the base currency changes conversions: with EUR as base
  // (rates relative to EUR), no JPY price exists, so the EUR annual price
  // 89.90 EUR * 160 = 14,384 JPY (zero-decimal).
  repo.setConfigValue('base_currency', 'EUR');
  repo.setConfigValue('default_currency', 'EUR');
  repo.setConfigValue(
    'exchange_rates',
    JSON.stringify({ EUR: 1, USD: 1.1, GBP: 0.89, IRR: 65000000, JPY: 160 }),
    'json',
  );
  repo.setConfigValue(
    'supported_currencies',
    JSON.stringify(['EUR', 'USD', 'GBP', 'IRR', 'JPY']),
    'json',
  );
  const reconfigured = repo.getBillingConfig();
  assert.equal(reconfigured.baseCurrency, 'EUR');
  assert.equal(reconfigured.exchangeRates.JPY, 160);

  const jpy = repo.resolvePlanPrice('premium_annual', { currency: 'JPY' });
  assert.equal(jpy.currency, 'JPY');
  assert.equal(jpy.interval, 'annual');
  assert.equal(jpy.amountCents, Math.round(89.9 * 160)); // 14384
  assert.equal(jpy.amountCents, 14384);
  assert.equal(jpy.source, 'converted_base');
  assert.equal(jpy.baseCurrency, 'EUR');
  assert.equal(jpy.exchangeRate, 160);
  assert.equal(formatMoney(jpy.amountCents, jpy.currency, 'en'), '¥14,384');
  assert.equal(currencyFractionDigits('JPY'), 0);

  // The default currency (EUR) is now used when none is supplied and its
  // stored price wins over conversion.
  const defaultedAnnual = repo.resolvePlanPrice('premium_annual');
  assert.equal(defaultedAnnual.currency, 'EUR');
  assert.equal(defaultedAnnual.amountCents, 8990);
  assert.equal(defaultedAnnual.source, 'plan_price');
});
