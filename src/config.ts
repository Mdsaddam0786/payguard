import { z } from 'zod';

const schema = z.object({
  PORT: z.coerce.number().default(4000),
  DATABASE_URL: z.string().min(1),
  GATEWAY: z.enum(['mock', 'razorpay']).default('mock'),
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),
  MOCK_GATEWAY_SECRET: z.string().default('mock_secret_change_me'),
  MOCK_GATEWAY_LATENCY_MS: z.coerce.number().int().min(0).default(50),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  METRICS_TOKEN: z.string().optional(),
  /** Parallel inbox loops per worker process (safe: SKIP LOCKED gives each loop a different event). */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = schema.parse(env);
  if (cfg.GATEWAY === 'razorpay') {
    if (!cfg.RAZORPAY_KEY_ID || !cfg.RAZORPAY_KEY_SECRET || !cfg.RAZORPAY_WEBHOOK_SECRET) {
      throw new Error('GATEWAY=razorpay needs RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET');
    }
    if (!cfg.RAZORPAY_KEY_ID.startsWith('rzp_test_')) {
      throw new Error('PayGuard only accepts Razorpay TEST keys (rzp_test_...)');
    }
  }
  return cfg;
}
