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

/** Every gateway (Razorpay, mock, later Stripe) implements this. */
export interface PaymentGateway {
  readonly name: string;
  createOrder(input: CreateOrderInput): Promise<GatewayOrder>;
  /** Checks the signature the checkout returns: HMAC_SHA256(order_id|payment_id, secret). */
  verifyCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean;
  fetchPayment(paymentId: string): Promise<GatewayPayment>;
}
