export interface CreateOrderInput {
  amount: number; // paise
  currency: string;
  receipt: string; // merchant order ref
}

export interface GatewayOrder {
  orderId: string;
  amount: number;
  currency: string;
}

export interface GatewayPayment {
  paymentId: string;
  orderId: string;
  status: 'created' | 'authorized' | 'captured' | 'failed' | 'refunded';
  amount: number;
}

export type WebhookEventType =
  | 'payment.authorized'
  | 'payment.captured'
  | 'payment.failed'
  | 'refund.processed'
  | 'refund.failed'
  | 'unsupported';

/** A gateway webhook reduced to what PayGuard needs. */
export interface WebhookEvent {
  eventId: string;
  type: WebhookEventType;
  rawType: string;
  orderId?: string;
  paymentId?: string;
  refundId?: string;
  amount?: number;
}

export class WebhookSignatureError extends Error {}
export class WebhookPayloadError extends Error {}

/** Every gateway (Razorpay, mock, later Stripe) implements this. */
export interface PaymentGateway {
  readonly name: string;
  createOrder(input: CreateOrderInput): Promise<GatewayOrder>;
  /** Checks the signature the checkout returns: HMAC_SHA256(order_id|payment_id, secret). */
  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
  createRefund(paymentId: string, amount: number): Promise<{ refundId: string }>;
  /** All payments the gateway has in a time window: the source of truth for reconciliation. */
  listPayments(from: Date, to: Date): Promise<GatewayPayment[]>;
  /** Verifies the webhook signature on the RAW body and normalizes the event. Throws WebhookSignatureError. */
  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): WebhookEvent;
}
