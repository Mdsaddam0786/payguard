import { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { z } from 'zod';
import { merchantAuth } from '../auth';
import { canonicalJson, sha256 } from '../crypto';
import { withTransaction } from '../db';
import { PaymentGateway } from '../gateway';
import { completeIdempotent, releaseIdempotent, startIdempotent } from '../idempotency';

const createBody = z.object({
  amount: z.number().int().positive(), // paise
  currency: z.string().length(3).toUpperCase().default('INR'),
  merchant_order_ref: z.string().min(1).max(100),
});

const verifyBody = z.object({
  gateway_payment_id: z.string().min(1).max(100),
  signature: z.string().min(1).max(200),
});

const idParam = z.object({ id: z.string().regex(/^\d+$/) });

type PaymentRow = {
  id: string;
  merchant_order_ref: string;
  amount: string;
  currency: string;
  status: string;
  gateway: string;
  gateway_order_id: string;
  gateway_payment_id: string | null;
  created_at: Date;
};

const toJson = (p: PaymentRow) => ({
  id: p.id,
  merchant_order_ref: p.merchant_order_ref,
  amount: Number(p.amount),
  currency: p.currency,
  status: p.status,
  gateway: p.gateway,
  gateway_order_id: p.gateway_order_id,
  gateway_payment_id: p.gateway_payment_id,
  created_at: p.created_at,
});

export function paymentRoutes(app: FastifyInstance, deps: { pool: Pool; gateway: PaymentGateway }) {
  const { pool, gateway } = deps;
  const auth = merchantAuth(pool);

  // Create a payment (idempotent)
  app.post('/v1/payments', { preHandler: auth }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 1 || key.length > 255) {
      return reply.code(400).send({ error: 'idempotency_key_required' });
    }
    const body = createBody.parse(req.body);
    const requestHash = sha256(`POST /v1/payments ${canonicalJson(body)}`);

    const start = await startIdempotent(pool, req.merchantId, key, requestHash);
    if (start.kind === 'replay') return reply.code(start.code).header('Idempotent-Replayed', 'true').send(start.body);
    if (start.kind === 'in_progress') return reply.code(409).send({ error: 'request_in_progress' });
    if (start.kind === 'mismatch') return reply.code(422).send({ error: 'idempotency_key_reused_with_different_body' });

    // We own the key. Call the gateway outside the DB transaction (never hold a transaction open over a network call).
    let order;
    try {
      order = await gateway.createOrder({ amount: body.amount, currency: body.currency, receipt: body.merchant_order_ref });
    } catch (err) {
      req.log.error({ err }, 'gateway createOrder failed');
      await releaseIdempotent(pool, req.merchantId, key);
      return reply.code(502).send({ error: 'gateway_error' });
    }

    try {
      const payment = await withTransaction(pool, async (client) => {
        const { rows } = await client.query<PaymentRow>(
          `INSERT INTO payments (merchant_id, merchant_order_ref, amount, currency, gateway, gateway_order_id)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [req.merchantId, body.merchant_order_ref, body.amount, body.currency, gateway.name, order.orderId],
        );
        const json = toJson(rows[0]);
        await completeIdempotent(client, req.merchantId, key, 201, json);
        return json;
      });
      return reply.code(201).send(payment);
    } catch (err) {
      // Known gap: the gateway order exists but our row doesn't. Week 3 reconciliation catches these.
      req.log.error({ err, gatewayOrderId: order.orderId }, 'saving payment failed after gateway order was created');
      await releaseIdempotent(pool, req.merchantId, key);
      return reply.code(500).send({ error: 'internal_error' });
    }
  });

  // Verify the checkout signature and mark the payment authorized (safe to call twice)
  app.post('/v1/payments/:id/verify', { preHandler: auth }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = verifyBody.parse(req.body);

    const { rows } = await pool.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 AND merchant_id = $2', [
      id,
      req.merchantId,
    ]);
    const payment = rows[0];
    if (!payment) return reply.code(404).send({ error: 'payment_not_found' });

    if (!gateway.verifyCheckoutSignature(payment.gateway_order_id, body.gateway_payment_id, body.signature)) {
      return reply.code(400).send({ error: 'invalid_signature' });
    }

    const updated = await pool.query<PaymentRow>(
      `UPDATE payments SET status = 'authorized', gateway_payment_id = $3, updated_at = now()
        WHERE id = $1 AND merchant_id = $2 AND status = 'created'
        RETURNING *`,
      [id, req.merchantId, body.gateway_payment_id],
    );
    if (updated.rowCount === 1) return reply.send(toJson(updated.rows[0]));

    // Already moved past 'created': same payment id means a harmless retry, anything else is a conflict
    if (payment.gateway_payment_id === body.gateway_payment_id) return reply.send(toJson(payment));
    return reply.code(409).send({ error: 'payment_already_verified_with_different_id' });
  });

  app.get('/v1/payments/:id', { preHandler: auth }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { rows } = await pool.query<PaymentRow>('SELECT * FROM payments WHERE id = $1 AND merchant_id = $2', [
      id,
      req.merchantId,
    ]);
    if (!rows[0]) return reply.code(404).send({ error: 'payment_not_found' });
    return reply.send(toJson(rows[0]));
  });
}
