import { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { PaymentGateway, WebhookPayloadError, WebhookSignatureError } from '../gateway';

/**
 * Store-then-process: verify the signature, save the event, return 200 fast.
 * No business logic here, so a slow DB step or a bug in processing can never
 * make the gateway time out and redeliver in a storm.
 */
export function webhookRoutes(app: FastifyInstance, deps: { pool: Pool; gateway: PaymentGateway }) {
  const { pool, gateway } = deps;

  // Encapsulated scope: only these routes get the raw Buffer body (needed for HMAC);
  // the rest of the API keeps normal JSON parsing.
  app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

    scope.post<{ Params: { gateway: string } }>('/webhooks/:gateway', async (req, reply) => {
      if (req.params.gateway !== gateway.name) return reply.code(404).send({ error: 'unknown_gateway' });
      if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'json_body_required' });

      let event;
      try {
        event = gateway.parseWebhook(req.body, req.headers);
      } catch (err) {
        if (err instanceof WebhookSignatureError) return reply.code(401).send({ error: 'invalid_signature' });
        if (err instanceof WebhookPayloadError) return reply.code(400).send({ error: 'invalid_payload', message: err.message });
        throw err;
      }

      const inserted = await pool.query(
        `INSERT INTO inbox_events (gateway, gateway_event_id, event_type, data, payload)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (gateway, gateway_event_id) DO NOTHING
         RETURNING id`,
        [gateway.name, event.eventId, event.rawType, JSON.stringify(event), req.body.toString('utf8')],
      );
      // 200 for duplicates too: the gateway only needs to know we have it.
      return reply.code(200).send({ received: true, duplicate: inserted.rowCount === 0 });
    });
  });
}
