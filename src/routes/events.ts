import { randomBytes } from 'node:crypto';
import { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { z } from 'zod';
import { merchantAuth } from '../auth';

const listQuery = z.object({
  status: z.enum(['pending', 'delivered', 'dead', 'skipped']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const idParam = z.object({ id: z.string().regex(/^(evt_)?\d+$/) });
const webhookBody = z.object({ url: z.string().url().max(500) });

const toJson = (o: any) => ({
  id: `evt_${o.id}`,
  type: o.event_type,
  status: o.status,
  attempts: o.attempts,
  last_status_code: o.last_status_code,
  last_error: o.last_error,
  next_attempt_at: o.next_attempt_at,
  created_at: o.created_at,
  delivered_at: o.delivered_at,
  data: o.data,
});

export function eventRoutes(app: FastifyInstance, deps: { pool: Pool }) {
  const { pool } = deps;
  const auth = merchantAuth(pool);

  // Merchant notifications, e.g. ?status=dead to see the dead-letter queue
  app.get('/v1/events', { preHandler: auth }, async (req) => {
    const q = listQuery.parse(req.query);
    const { rows } = await pool.query(
      `SELECT * FROM outbox WHERE merchant_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY id DESC LIMIT $3`,
      [req.merchantId, q.status ?? null, q.limit],
    );
    return { events: rows.map(toJson) };
  });

  // Re-send a dead (or already delivered) event: e.g. after the merchant fixed their endpoint
  app.post('/v1/events/:id/replay', { preHandler: auth }, async (req, reply) => {
    const id = idParam.parse(req.params).id.replace('evt_', '');
    const { rows } = await pool.query(
      `UPDATE outbox SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL
        WHERE id = $1 AND merchant_id = $2 AND status IN ('dead', 'delivered', 'skipped')
        RETURNING *`,
      [id, req.merchantId],
    );
    if (rows[0]) return reply.send(toJson(rows[0]));
    const exists = await pool.query('SELECT status FROM outbox WHERE id = $1 AND merchant_id = $2', [id, req.merchantId]);
    if (!exists.rows[0]) return reply.code(404).send({ error: 'event_not_found' });
    return reply.code(409).send({ error: 'event_still_pending' });
  });

  // Set the merchant's webhook URL; a signing secret is created once and returned only then
  app.put('/v1/merchant/webhook', { preHandler: auth }, async (req) => {
    const { url } = webhookBody.parse(req.body);
    const secret = `whsec_${randomBytes(24).toString('hex')}`;
    const { rows } = await pool.query(
      `UPDATE merchants SET webhook_url = $2, webhook_secret = COALESCE(webhook_secret, $3)
        WHERE id = $1 RETURNING webhook_url, (webhook_secret = $3) AS created`,
      [req.merchantId, url, secret],
    );
    return { webhook_url: rows[0].webhook_url, ...(rows[0].created ? { webhook_secret: secret } : {}) };
  });
}
