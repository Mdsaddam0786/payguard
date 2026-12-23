import { createServer, IncomingHttpHeaders, Server } from 'node:http';
import { AddressInfo } from 'node:net';

export type Received = { headers: IncomingHttpHeaders; body: string };

/** A fake merchant endpoint: records every delivery and can be told to fail. */
export async function startMerchantServer() {
  const received: Received[] = [];
  let respondWith = 200;
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.statusCode = respondWith;
      res.end(respondWith < 300 ? 'ok' : 'error');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/webhooks/payguard`,
    received,
    setStatus: (code: number) => {
      respondWith = code;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
