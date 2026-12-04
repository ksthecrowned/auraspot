import { NYOLE_PROVIDER, type PaymentStatus } from './nyole';
import { SASPAY_PROVIDER } from './saspay';

const HOSTED_CHECKOUT = new Set([NYOLE_PROVIDER, SASPAY_PROVIDER]);

const PAYMENT_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  pending: ['success', 'failed', 'cancelled'],
  success: ['refunded'],
  failed: [],
  cancelled: [],
  refunded: [],
};

// A hosted checkout (Nyole, SasPay) cannot be voided at the provider: after
// we expire a stale payment the payer can still pay it. That money is real,
// so it is credited. Mobile money requests expire at the operator.
export function canTransition(
  provider: string,
  from: PaymentStatus,
  to: PaymentStatus
) {
  if (PAYMENT_TRANSITIONS[from].includes(to)) {
    return true;
  }
  return (
    HOSTED_CHECKOUT.has(provider) && from === 'cancelled' && to === 'success'
  );
}
