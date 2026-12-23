import Fastify from 'fastify';
import { Pool } from 'pg';
import { ZodError } from 'zod';
import { PaymentGateway } from './gateway';
import { eventRoutes } from './routes/events';
import { paymentRoutes } from './routes/payments';
import { refundRoutes } from './routes/refunds';
import { webhookRoutes } from './routes/webhooks';

export function buildApp(deps: { pool: Pool; gateway: PaymentGateway; logger?: boolean }) {
  const app = Fastify({ logger: deps.logger ?? true });
  app.decorateRequest('merchantId', '');

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: 'validation_error', details: err.issues });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal_error' });
  });

  app.get('/health', async () => {
    await deps.pool.query('SELECT 1');
    return { ok: true };
  });

  paymentRoutes(app, deps);
  refundRoutes(app, deps);
  webhookRoutes(app, deps);
  eventRoutes(app, deps);
  return app;
}
