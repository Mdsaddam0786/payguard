export type PaymentStatus = 'created' | 'authorized' | 'captured' | 'failed' | 'partially_refunded' | 'refunded';

/**
 * Allowed payment transitions driven by gateway events.
 * - failed -> authorized/captured: the customer retried on the same order and a new attempt succeeded.
 * - Anything not listed (e.g. captured -> authorized) is a late or duplicate event and is ignored.
 * Refund statuses are set by refund events, not by this table.
 */
const ALLOWED: Record<PaymentStatus, PaymentStatus[]> = {
  created: ['authorized', 'captured', 'failed'],
  authorized: ['captured', 'failed'],
  failed: ['authorized', 'captured'],
  captured: [],
  partially_refunded: [],
  refunded: [],
};

export type Decision = 'apply' | 'noop' | 'ignore';

export function decide(current: PaymentStatus, target: PaymentStatus): Decision {
  if (current === target) return 'noop';
  return ALLOWED[current].includes(target) ? 'apply' : 'ignore';
}
