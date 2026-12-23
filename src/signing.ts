import { hmacSha256, safeEqualHex } from './crypto';

/**
 * PayGuard -> merchant webhook signing (same idea as Stripe):
 *   X-PayGuard-Timestamp: unix seconds
 *   X-PayGuard-Signature: v1=HMAC_SHA256(secret, `${timestamp}.${rawBody}`)
 * Signing the timestamp too means an attacker can't capture an old delivery
 * and replay it later: the receiver rejects timestamps outside the tolerance.
 */
export function signPayload(secret: string, rawBody: string, timestamp = Math.floor(Date.now() / 1000)) {
  return { timestamp: String(timestamp), signature: `v1=${hmacSha256(secret, `${timestamp}.${rawBody}`)}` };
}

export type VerifyResult = { ok: true } | { ok: false; reason: 'missing_headers' | 'bad_signature' | 'timestamp_out_of_tolerance' };

/** For merchants (e.g. the E-Commerce API): verify a PayGuard webhook before trusting it. */
export function verifyPayGuardWebhook(
  rawBody: string,
  headers: Record<string, string | string[] | undefined>,
  secret: string,
  toleranceSeconds = 300,
  now = Math.floor(Date.now() / 1000),
): VerifyResult {
  const get = (n: string) => {
    const v = headers[n];
    return Array.isArray(v) ? v[0] : v;
  };
  const ts = get('x-payguard-timestamp');
  const sig = get('x-payguard-signature');
  if (!ts || !sig) return { ok: false, reason: 'missing_headers' };
  if (!/^\d+$/.test(ts) || Math.abs(now - Number(ts)) > toleranceSeconds) {
    return { ok: false, reason: 'timestamp_out_of_tolerance' };
  }
  const expected = `v1=${hmacSha256(secret, `${ts}.${rawBody}`)}`;
  return safeEqualHex(expected, sig) ? { ok: true } : { ok: false, reason: 'bad_signature' };
}
