// The engine's request log never holds an invitation token (review I-A): a path segment after '/invite/' and any
// `token` query parameter are written as '[redacted]', on every route, matched or not.

import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { LOGGER_OPTIONS, redactUrl, redactedNotFound, requestLogSerializer } from './log-redact';

const SECRET = 'q7Zr4uV1x9KpL2mN8bT6yW3sA5dF0gHj';

describe('redactUrl', () => {
  it.each([
    [`/v1/counterparties/invite/${SECRET}`, '/v1/counterparties/invite/[redacted]'],
    [`/v1/sellers/invite/${SECRET}`, '/v1/sellers/invite/[redacted]'],
    [`/v1/counterparties/invite/${SECRET}/resend`, '/v1/counterparties/invite/[redacted]/resend'],
    [`/register?token=${SECRET}`, '/register?token=[redacted]'],
    [`/x?a=1&token=${SECRET}&b=2`, '/x?a=1&token=[redacted]&b=2'],
    [`/x?TOKEN=${SECRET}`, '/x?TOKEN=[redacted]'],
    [`/v1/counterparties/invite/view`, '/v1/counterparties/invite/[redacted]'],
    ['/v1/deals/123?state=DRAFT', '/v1/deals/123?state=DRAFT'],
    ['/v1/me', '/v1/me'],
  ])('%s -> %s', (url, out) => {
    expect(redactUrl(url)).toBe(out);
  });

  it('copes with nothing', () => {
    expect(redactUrl(undefined)).toBe('');
  });
});

describe('the request log', () => {
  it('writes no token for any route, matched or not', async () => {
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _e, cb) { lines.push(String(chunk)); cb(); } });
    const app = Fastify({ logger: { ...LOGGER_OPTIONS, stream } as any });
    app.get('/v1/counterparties/invite/:t', async () => ({ ok: true }));
    app.get('/x', async () => ({ ok: true }));
    app.setNotFoundHandler(redactedNotFound);
    await app.inject({ method: 'GET', url: `/v1/counterparties/invite/${SECRET}` });
    await app.inject({ method: 'GET', url: `/x?token=${SECRET}` });
    const missing = await app.inject({ method: 'GET', url: `/v1/sellers/invite/${SECRET}` }); // no such route: a 404, still logged
    expect(missing.statusCode).toBe(404);
    expect(missing.body).not.toContain(SECRET);
    await app.close();
    const all = lines.join('');
    expect(all).toContain('incoming request');
    expect(all).toContain('[redacted]');
    expect(all).not.toContain(SECRET);
  });

  it('keeps what the default serializer logs', () => {
    const out = requestLogSerializer({ method: 'GET', url: '/v1/me', hostname: 'h', ip: '1.2.3.4', socket: { remotePort: 5 } } as any);
    expect(out).toEqual({ method: 'GET', url: '/v1/me', hostname: 'h', remoteAddress: '1.2.3.4', remotePort: 5 });
  });
});
