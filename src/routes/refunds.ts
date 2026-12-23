import { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { z } from 'zod';
import { merchantAuth } from '../auth';
import { canonicalJson, sha256 } from '../crypto';
import { withTransaction } from '../db';
import { PaymentGateway } from '../gateway';
import { completeIdempotent, releaseIdempotent, startIdempotent } from '../idempotency';

const refundBody = z.object({
  payment_id: z.string().regex(/^\d+$/),
  amount: z.number().int().positive(), // paise
});

type RefundRow = {
  id: string;
  payment_id: string;
  amount: string;
  status: string;
  gateway_refund_id: string | null;
  created_at: Date;
};

const toJson = (r: RefundRow) => ({
  id: r.id,
  payment_id: r.payment_id,
  amount: Number(r.amount),
  status: r.status,
  gateway_refund_id: r.gateway_refund_id,
  created_at: r.created_at,
});

class HttpError extends Error {
  constructor(public code: number, public body: Record<string, unknown>) {
    super(String(body.error));
  }
}

export function refundRoutes(app: FastifyInstance, deps: { pool: Pool; gateway: PaymentGateway }) {
  const { pool, gateway } = deps;
  const auth = merchantAuth(pool);

  /**
   * Three steps, so no lock is held during the gateway call:
   * 1. Lock the payment, check the refundable amount, insert a 'pending' refund (reserves the amount).
   * 2. Call the gateway (no transaction open).
   * 3. Save the gateway refund id ('processing'). The refund.processed webhook finishes it.
   */
  app.post('/v1/refunds', { preHandler: auth }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 1 || key.length > 255) {
      return reply.code(400).send({ error: 'idempotency_key_required' });
    }
    const body = refundBody.parse(req.body);
    const requestHash = sha256(`POST /v1/refunds ${canonicalJson(body)}`);

    const start = await startIdempotent(pool, req.merchantId, key, requestHash);
    if (start.kind === 'replay') return reply.code(start.code).header('Idempotent-Replayed', 'true').send(start.body);
    if (start.kind === 'in_progress') return reply.code(409).send({ error: 'request_in_progress' });
    if (start.kind === 'mismatch') return reply.code(422).send({ error: 'idempotency_key_reused_with_different_body' });

    // Step 1: reserve
    let reserved: { refund: RefundRow; gatewayPaymentId: string };
    try {
      reserved = await withTransaction(pool, async (client) => {
        const p = (
          await client.query('SELECT * FROM payments WHERE id = $1 AND merchant_id = $2 FOR UPDATE', [
            body.payment_id,
            req.merchantId,
          ])
        ).rows[0];
        if (!p) throw new HttpError(404, { error: 'payment_not_found' });
        if (!['captured', 'partially_refunded'].includes(p.status) || !p.gateway_payment_id) {
          throw new HttpError(409, { error: 'payment_not_refundable', status: p.status });
        }
        // Pending and processing refunds count too, so two concurrent refunds can't both pass this check.
        const used = await client.query<{ total: string }>(
          `SELECT COALESCE(SUM(amount), 0) AS total FROM refunds WHERE payment_id = $1 AND status <> 'failed'`,
          [p.id],
        );
        const refundable = Number(p.amount) - Number(used.rows[0].total);
        if (body.amount > refundable) {
          throw new HttpError(422, { error: 'refund_exceeds_refundable_amount', refundable });
        }
        const r = await client.query<RefundRow>(
          `INSERT INTO refunds (payment_id, merchant_id, amount) VALUES ($1, $2, $3) RETURNING *`,
          [p.id, req.merchantId, body.amount],
        );
        return { refund: r.rows[0], gatewayPaymentId: p.gateway_payment_id as string };
      });
    } catch (err) {
      await releaseIdempotent(pool, req.merchantId, key); // business errors: let the client retry after fixing
      if (err instanceof HttpError) return reply.code(err.code).send(err.body);
      throw err;
    }

    // Step 2: gateway call
    let gatewayRefundId: string;
    try {
      gatewayRefundId = (await gateway.createRefund(reserved.gatewayPaymentId, body.amount)).refundId;
    } catch (err) {
      req.log.error({ err }, 'gateway createRefund failed');
      await pool.query(`UPDATE refunds SET status = 'failed', updated_at = now() WHERE id = $1`, [reserved.refund.id]);
      await releaseIdempotent(pool, req.merchantId, key);
      return reply.code(502).send({ error: 'gateway_error' });
    }

    // Step 3: record it
    const json = await withTransaction(pool, async (client) => {
      const r = await client.query<RefundRow>(
        `UPDATE refunds SET status = 'processing', gateway_refund_id = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [reserved.refund.id, gatewayRefundId],
      );
      const out = toJson(r.rows[0]);
      await completeIdempotent(client, req.merchantId, key, 201, out);
      return out;
    });
    return reply.code(201).send(json);
  });
}
