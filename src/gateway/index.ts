import { Config } from '../config';
import { MockGateway } from './mock';
import { RazorpayGateway } from './razorpay';
import { PaymentGateway } from './types';

export function createGateway(cfg: Config): PaymentGateway {
  if (cfg.GATEWAY === 'razorpay') {
    return new RazorpayGateway(cfg.RAZORPAY_KEY_ID!, cfg.RAZORPAY_KEY_SECRET!, cfg.RAZORPAY_WEBHOOK_SECRET!);
  }
  return new MockGateway(cfg.MOCK_GATEWAY_SECRET, cfg.MOCK_GATEWAY_LATENCY_MS);
}

export * from './types';
