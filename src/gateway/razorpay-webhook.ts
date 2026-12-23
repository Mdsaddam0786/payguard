import { hmacSha256, safeEqualHex, sha256 } from '../crypto';
import { WebhookEvent, WebhookEventType, WebhookPayloadError, WebhookSignatureError } from './types';

const header = (h: Record<string, string | string[] | undefined>, name: string) => {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
};

const SUPPORTED: WebhookEventType[] = [
  'payment.authorized',
  'payment.captured',
  'payment.failed',
  'refund.processed',
  'refund.failed',
];

/**
 * Razorpay webhook format (the mock gateway uses the same format):
 * X-Razorpay-Signature = HMAC_SHA256(raw body, webhook secret).
 * The signature must be checked on the exact bytes received: re-serialising
 * parsed JSON can change spacing/key order and break the signature.
 */
export function parseRazorpayWebhook(
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  secret: string,
): WebhookEvent {
  const signature = header(headers, 'x-razorpay-signature');
  if (!signature || !safeEqualHex(hmacSha256(secret, rawBody.toString('utf8')), signature)) {
    throw new WebhookSignatureError('invalid webhook signature');
  }

  let body: any;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new WebhookPayloadError('webhook body is not valid JSON');
  }
  if (typeof body?.event !== 'string') throw new WebhookPayloadError('missing event field');

  // Razorpay sends a unique id per event; fall back to a hash of the body so redeliveries still dedupe.
  const eventId = header(headers, 'x-razorpay-event-id') ?? `sha256:${sha256(rawBody.toString('utf8'))}`;
  const rawType: string = body.event;
  const type = (SUPPORTED as string[]).includes(rawType) ? (rawType as WebhookEventType) : 'unsupported';

  if (type.startsWith('payment.')) {
    const p = body.payload?.payment?.entity;
    if (!p?.id || !p?.order_id) throw new WebhookPayloadError('payment entity missing id/order_id');
    return { eventId, type, rawType, paymentId: p.id, orderId: p.order_id, amount: Number(p.amount) };
  }
  if (type.startsWith('refund.')) {
    const r = body.payload?.refund?.entity;
    if (!r?.id || !r?.payment_id) throw new WebhookPayloadError('refund entity missing id/payment_id');
    return { eventId, type, rawType, refundId: r.id, paymentId: r.payment_id, amount: Number(r.amount) };
  }
  return { eventId, type, rawType };
}
