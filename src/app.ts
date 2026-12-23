import { randomUUID } from 'node:crypto';
import Fastify, { FastifyServerOptions } from 'fastify';
import { Pool } from 'pg';
import { ZodError } from 'zod';
import { safeEqualHex, sha256 } from './crypto';
import { PaymentGateway } from './gateway';
import { HttpMetrics, queueMetrics } from './metrics';
import { eventRoutes } from './routes/events';
import { paymentRoutes } from './routes/payments';
import { refundRoutes } from './routes/refunds';
import { webhookRoutes } from './routes/webhooks';

export type AppDeps = {
  pool: Pool;
  gateway: PaymentGateway;
  logger?: FastifyServerOptions['logger'];
  /** If set, GET /metrics requires `Authorization: Bearer <token>`. */
  metricsToken?: string;
};

const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

export function buildApp(deps: AppDeps) {
  const app = Fastify({
    logger: deps.logger ?? true,
    // Keep a caller's X-Request-Id (if it looks sane) so one id follows a request across services
    genReqId: (req) => {
      const h = req.headers['x-request-id'];
      return typeof h === 'string' && REQUEST_ID.test(h) ? h : randomUUID();
    },
  });
  const http = new HttpMetrics();
  app.decorateRequest('merchantId', '');

  app.addHook('onSend', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });
  app.addHook('onResponse', async (req, reply) => {
    http.observe(req.method, req.routeOptions.url ?? 'unmatched', reply.statusCode, reply.elapsedTime / 1000);
  });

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

  app.get('/metrics', async (req, reply) => {
    if (deps.metricsToken) {
      const given = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (!safeEqualHex(sha256(given), sha256(deps.metricsToken))) return reply.code(401).send({ error: 'unauthorized' });
    }
    const body = `${http.render()}\n${await queueMetrics(deps.pool)}\n`;
    return reply.type('text/plain; version=0.0.4').send(body);
  });

  paymentRoutes(app, deps);
  refundRoutes(app, deps);
  webhookRoutes(app, deps);
  eventRoutes(app, deps);
  return app;
}
