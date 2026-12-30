/**
 * Typed errors shared by the billing repository, the payment adapter and the
 * entitlement service.
 */

export type BillingErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_CURRENCY'
  | 'USER_NOT_FOUND'
  | 'PLAN_NOT_FOUND'
  | 'PLAN_INACTIVE'
  | 'PRICE_NOT_FOUND'
  | 'INTERVAL_NOT_AVAILABLE'
  | 'CURRENCY_NOT_SUPPORTED'
  | 'UNKNOWN_PROVIDER'
  | 'PAYMENT_FAILED'
  | 'ALREADY_SUBSCRIBED'
  | 'SUBSCRIPTION_NOT_FOUND'
  | 'SUBSCRIPTION_NOT_ACTIVE'
  | 'RENEWAL_BLOCKED'
  | 'COUPON_NOT_FOUND'
  | 'COUPON_INVALID'
  | 'COUPON_EXPIRED'
  | 'COUPON_NOT_APPLICABLE'
  | 'COUPON_LIMIT_REACHED';

/** Error raised for invalid billing input or an illegal lifecycle transition. */
export class BillingError extends Error {
  readonly code: BillingErrorCode;

  constructor(code: BillingErrorCode, message: string) {
    super(message);
    this.name = 'BillingError';
    this.code = code;
  }
}

export function isBillingError(value: unknown): value is BillingError {
  return value instanceof BillingError;
}

export type EntitlementErrorCode =
  | 'INVALID_INPUT'
  | 'PREMIUM_RECIPE_REQUIRED'
  | 'AI_NOT_AVAILABLE'
  | 'AI_QUOTA_EXHAUSTED'
  | 'AI_PREMIUM_FEATURE_REQUIRED'
  | 'AI_FEATURE_DISABLED'
  | 'AI_NOT_ENTITLED'
  | 'AI_INVALID_FEATURE'
  | 'AI_INVALID_INPUT';

/** Error raised when server-side entitlement enforcement denies an action. */
export class EntitlementError extends Error {
  readonly code: EntitlementErrorCode;

  constructor(code: EntitlementErrorCode, message: string) {
    super(message);
    this.name = 'EntitlementError';
    this.code = code;
  }
}

export function isEntitlementError(value: unknown): value is EntitlementError {
  return value instanceof EntitlementError;
}
