import Fastify from 'fastify';
import { errorReply } from './error-reply';
import { CurrencyTokenMissingError } from './fiat/banks';

/**
 * The one error the app words itself: a deal whose mirror token cannot be resolved. Every other error's reply must be
 * Fastify's own to the byte, so each is asked of two servers, one with the handler and one without.
 */
const named = (statusCode: number, code?: string) => Object.assign(new Error('the reason'), { statusCode, ...(code ? { code } : {}) });
const thrown: Record<string, unknown> = {
  plain: new Error('boom'), conflict: named(409), coded: named(403, 'SOME_CODE'), status: Object.assign(new Error('s'), { status: 404 }),
  low: named(200), object: { statusCode: 429, message: 'slow down' }, bare: { hello: 'world' }, text: 'just text',
};

function server(withHandler: boolean) {
  const app = Fastify();
  if (withHandler) app.setErrorHandler(errorReply);
  app.get('/throw/:what', async (req) => { throw thrown[(req.params as any).what]; });
  app.get('/sent', async (_req, reply) => reply.code(418).send(new Error('sent')));
  app.get('/set-then-thrown', async (_req, reply) => { reply.code(422); throw new Error('later'); });
  app.get('/missing', async () => { throw new CurrencyTokenMissingError('BTC'); });
  app.post('/schema', { schema: { body: { type: 'object', required: ['a'], properties: { a: { type: 'string', pattern: '^x$' } } } } }, async () => ({ ok: true }));
  return app;
}

describe('the error handler', () => {
  it('says why a token cannot be resolved, where the app reads it, with its code', async () => {
    const res = await server(true).inject({ method: 'GET', url: '/missing' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: new CurrencyTokenMissingError('BTC').message, code: 'CURRENCY_TOKEN_MISSING' });
  });

  const asked: Array<[string, any]> = [
    ...Object.keys(thrown).map((w): [string, any] => [`thrown ${w}`, { method: 'GET', url: `/throw/${w}` }]),
    ['sent', { method: 'GET', url: '/sent' }],
    ['thrown after a status', { method: 'GET', url: '/set-then-thrown' }],
    ['refused by the schema', { method: 'POST', url: '/schema', payload: { a: 'y' } }],
    ['malformed JSON', { method: 'POST', url: '/schema', headers: { 'content-type': 'application/json' }, payload: '{' }],
    ['an unknown content type', { method: 'POST', url: '/schema', headers: { 'content-type': 'x/y' }, payload: 'z' }],
    ['no such route', { method: 'GET', url: '/nowhere' }],
  ];
  it.each(asked)('leaves every other reply as it was: %s', async (_name, req) => {
    const [a, b] = await Promise.all([server(true).inject(req), server(false).inject(req)]);
    expect([a.statusCode, a.body, a.headers['content-type']]).toEqual([b.statusCode, b.body, b.headers['content-type']]);
  });
});
