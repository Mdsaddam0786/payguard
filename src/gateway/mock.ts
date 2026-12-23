import { randomBytes } from 'node:crypto';
import { hmacSha256, safeEqualHex } from '../crypto';
import { parseRazorpayWebhook } from './razorpay-webhook';
import { CreateOrderInput, GatewayOrder, GatewayPayment, PaymentGateway, WebhookEvent } from './types';

/**
 * In-memory gateway for tests and load tests. Behaves like Razorpay's
 * order, signature, refund and webhook formats, and counts calls so tests
 * can prove "exactly one gateway call per idempotency key".
 */
export class MockGateway implements PaymentGateway {
  readonly name = 'mock';
  createOrderCalls = 0;
  createRefundCalls = 0;
  failNextRefund = false; // test switch: simulate a gateway error
  private payments = new Map<string, GatewayPayment>();

  constructor(private readonly secret: string, private readonly latencyMs = 50) {}

  private delay() {
    return new Promise((r) => setTimeout(r, this.latencyMs)); // simulate network time so races can happen
  }

  async createOrder(input: CreateOrderInput): Promise<GatewayOrder> {
    this.createOrderCalls++;
    await this.delay();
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

  async createRefund(_paymentId: string, _amount: number): Promise<{ refundId: string }> {
    this.createRefundCalls++;
    await this.delay();
    if (this.failNextRefund) {
      this.failNextRefund = false;
      throw new Error('mock gateway refund error');
    }
    return { refundId: `rfnd_mock_${randomBytes(8).toString('hex')}` };
  }

  /** Test helper: set what the gateway "really" has, to simulate lost webhooks and orphans. */
  setGatewayPayment(p: GatewayPayment) {
    this.payments.set(p.paymentId, p);
  }

  async listPayments(_from: Date, _to: Date): Promise<GatewayPayment[]> {
    return [...this.payments.values()];
  }

  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): WebhookEvent {
    return parseRazorpayWebhook(rawBody, headers, this.secret);
  }
}
