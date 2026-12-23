import { randomBytes } from 'node:crypto';
import { hmacSha256, safeEqualHex } from '../crypto';
import { CreateOrderInput, GatewayOrder, GatewayPayment, PaymentGateway } from './types';

/**
 * In-memory gateway for tests and load tests. Behaves like Razorpay's
 * order + signature flow, and counts calls so tests can prove
 * "exactly one gateway call per idempotency key".
 */
export class MockGateway implements PaymentGateway {
  readonly name = 'mock';
  createOrderCalls = 0;
  private payments = new Map<string, GatewayPayment>();

  constructor(private readonly secret: string, private readonly latencyMs = 50) {}

  async createOrder(input: CreateOrderInput): Promise<GatewayOrder> {
    this.createOrderCalls++;
    await new Promise((r) => setTimeout(r, this.latencyMs)); // simulate network time so races can happen
    return { orderId: `order_mock_${randomBytes(8).toString('hex')}`, amount: input.amount, currency: input.currency };
  }

  /** Test helper: what the checkout would return after a successful payment. */
  simulateCheckout(orderId: string, amount: number) {
    const paymentId = `pay_mock_${randomBytes(8).toString('hex')}`;
    this.payments.set(paymentId, { paymentId, orderId, status: 'authorized', amount });
    return { paymentId, signature: hmacSha256(this.secret, `${orderId}|${paymentId}`) };
  }

  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean {
    return safeEqualHex(hmacSha256(this.secret, `${orderId}|${paymentId}`), signature);
  }

  async fetchPayment(paymentId: string): Promise<GatewayPayment> {
    const p = this.payments.get(paymentId);
    if (!p) throw new Error(`mock payment ${paymentId} not found`);
    return p;
  }
}
