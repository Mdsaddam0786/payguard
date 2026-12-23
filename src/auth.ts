import { FastifyReply, FastifyRequest } from 'fastify';
import { Pool } from 'pg';
import { sha256 } from './crypto';

declare module 'fastify' {
  interface FastifyRequest {
    merchantId: string;
  }
}

/** Authorization: Bearer <api key>. Only the sha256 of the key is stored. */
export function merchantAuth(pool: Pool) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const header = req.headers.authorization ?? '';
    const [scheme, key] = header.split(' ');
    if (scheme !== 'Bearer' || !key) {
      return reply.code(401).send({ error: 'missing_api_key' });
    }
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM merchants WHERE api_key_hash = $1', [sha256(key)]);
    if (rows.length === 0) {
      return reply.code(401).send({ error: 'invalid_api_key' });
    }
    req.merchantId = rows[0].id;
  };
}
