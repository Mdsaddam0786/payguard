import { hmacSha256, safeEqualHex } from '../crypto';
import { parseRazorpayWebhook } from './razorpay-webhook';
import { CreateOrderInput, GatewayOrder, GatewayPayment, PaymentGateway, WebhookEvent } from './types';

const API = 'https://api.razorpay.com/v1';

/** Razorpay TEST mode adapter, using the REST API directly (no SDK). */
export class RazorpayGateway implements PaymentGateway {
  readonly name = 'razorpay';

  constructor(
    private readonly keyId: string,
    private readonly keySecret: string,
    private readonly webhookSecret: string,
  ) {}

  private get authHeader() {
    return 'Basic ' + Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64');
  }

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: { Authorization: this.authHeader, 'Content-Type': 'application/json', ...init.headers },
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json()) as any;
    if (!res.ok) {
      throw new Error(`Razorpay ${res.status}: ${body?.error?.description ?? 'unknown error'}`);
    }
    return body as T;
  }

  async createOrder(input: CreateOrderInput): Promise<GatewayOrder> {
    const order = await this.call<{ id: string; amount: number; currency: string }>('/orders', {
      method: 'POST',
      body: JSON.stringify({ amount: input.amount, currency: input.currency, receipt: input.receipt }),
    });
    return { orderId: order.id, amount: order.amount, currency: order.currency };
  }

  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean {
    return safeEqualHex(hmacSha256(this.keySecret, `${orderId}|${paymentId}`), signature);
  }

  async fetchPayment(paymentId: string): Promise<GatewayPayment> {
    const p = await this.call<{ id: string; order_id: string; status: GatewayPayment['status']; amount: number }>(
      `/payments/${encodeURIComponent(paymentId)}`,
    );
    return { paymentId: p.id, orderId: p.order_id, status: p.status, amount: p.amount };
  }

  async createRefund(paymentId: string, amount: number): Promise<{ refundId: string }> {
    const r = await this.call<{ id: string }>(`/payments/${encodeURIComponent(paymentId)}/refund`, {
      method: 'POST',
      body: JSON.stringify({ amount }),
    });
    return { refundId: r.id };
  }

  async listPayments(from: Date, to: Date): Promise<GatewayPayment[]> {
    const all: GatewayPayment[] = [];
    const fromS = Math.floor(from.getTime() / 1000);
    const toS = Math.floor(to.getTime() / 1000);
    for (let skip = 0; ; skip += 100) {
      const page = await this.call<{ items: { id: string; order_id: string; status: GatewayPayment['status']; amount: number }[] }>(
        `/payments?from=${fromS}&to=${toS}&count=100&skip=${skip}`,
      );
      all.push(...page.items.map((p) => ({ paymentId: p.id, orderId: p.order_id, status: p.status, amount: p.amount })));
      if (page.items.length < 100) return all;
    }
  }

  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): WebhookEvent {
    return parseRazorpayWebhook(rawBody, headers, this.webhookSecret);
  }
}
