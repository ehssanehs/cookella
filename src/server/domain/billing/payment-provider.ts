/**
 * Payment-provider adapter (PRD section 14.3, 31).
 *
 * Billing code never talks to a real payment network. It charges through this
 * interface, and the only implementation shipped is `LocalPaymentProvider`: a
 * deterministic, offline provider that derives stable identifiers from a hash
 * of the charge request and approves every charge unless a test explicitly
 * injects a decline rule. Swapping in another provider later means
 * implementing this interface and registering it with the billing repository.
 */
import { createHash } from 'node:crypto';

export type BillingInterval = 'monthly' | 'annual';

export interface PaymentChargeRequest {
  readonly userId: number;
  readonly planCode: string;
  readonly interval: BillingInterval;
  readonly amountCents: number;
  readonly currency: string;
  readonly idempotencyKey: string;
  readonly now: string;
}

export interface PaymentChargeResult {
  readonly status: 'succeeded' | 'failed';
  readonly provider: string;
  readonly providerCustomerId: string | null;
  readonly providerSubscriptionId: string | null;
  readonly providerTransactionId: string | null;
  readonly failureReason: string | null;
}

export interface PaymentRefundRequest {
  readonly transactionId: string;
  readonly amountCents: number;
  readonly currency: string;
}

export interface PaymentRefundResult {
  readonly status: 'succeeded' | 'failed';
  readonly providerRefundId: string | null;
  readonly failureReason: string | null;
}

export interface PaymentProvider {
  readonly name: string;
  charge(request: PaymentChargeRequest): PaymentChargeResult;
  refund?(request: PaymentRefundRequest): PaymentRefundResult;
}

export interface LocalPaymentProviderOptions {
  /**
   * Optional deterministic decline predicate used by tests to simulate a
   * failed payment. Returning true makes `charge` fail with a stable reason.
   */
  readonly decline?: (request: PaymentChargeRequest) => boolean;
}

/** Deterministic offline provider. Never performs I/O or network access. */
export class LocalPaymentProvider implements PaymentProvider {
  readonly name = 'local';
  private readonly decline: (request: PaymentChargeRequest) => boolean;

  constructor(options: LocalPaymentProviderOptions = {}) {
    this.decline = options.decline ?? (() => false);
  }

  charge(request: PaymentChargeRequest): PaymentChargeResult {
    const digest = createHash('sha256')
      .update(
        [
          'cookella-local-charge',
          String(request.userId),
          request.planCode,
          request.interval,
          request.currency,
          String(request.amountCents),
          request.idempotencyKey,
        ].join('|'),
      )
      .digest('hex');

    const providerCustomerId = `loc_cus_${digest.slice(0, 16)}`;
    const providerSubscriptionId = `loc_sub_${digest.slice(16, 32)}`;
    const providerTransactionId = `loc_txn_${digest.slice(32, 48)}`;

    if (request.amountCents > 0 && this.decline(request)) {
      return {
        status: 'failed',
        provider: this.name,
        providerCustomerId,
        providerSubscriptionId: null,
        providerTransactionId: null,
        failureReason: 'declined_by_local_provider',
      };
    }

    return {
      status: 'succeeded',
      provider: this.name,
      providerCustomerId,
      providerSubscriptionId,
      providerTransactionId,
      failureReason: null,
    };
  }

  refund(request: PaymentRefundRequest): PaymentRefundResult {
    const digest = createHash('sha256')
      .update(
        [
          'cookella-local-refund',
          request.transactionId,
          request.currency,
          String(request.amountCents),
        ].join('|'),
      )
      .digest('hex');
    return {
      status: 'succeeded',
      providerRefundId: `loc_ref_${digest.slice(0, 16)}`,
      failureReason: null,
    };
  }
}
