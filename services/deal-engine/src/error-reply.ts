import type { FastifyReply, FastifyRequest } from 'fastify';
import { CurrencyTokenMissingError } from './fiat/banks';

/**
 * The server's error handler. A deal whose mirror token cannot be resolved
 * (its rail is off) can throw out of any route that touches its money:
 * answered as every refusal is, the sentence in `error` and a `code`, where
 * Fastify's own body would put only "Conflict". Every other error is handed
 * on to Fastify's handler, so its reply is the one it always was.
 */
export function errorReply(error: unknown, _req: FastifyRequest, reply: FastifyReply) {
  if (error instanceof CurrencyTokenMissingError) {
    return reply.code(error.statusCode).send({ error: error.message, code: 'CURRENCY_TOKEN_MISSING' });
  }
  if (!(error instanceof Error)) {
    // Something thrown that is no Error is sent as it is: only its status is Fastify's to set (lib/error-status.js).
    const status = (error as any)?.statusCode ?? (error as any)?.status;
    if (reply.statusCode === 200) reply.code(status >= 400 ? status : 500);
  }
  return reply.send(error);
}
