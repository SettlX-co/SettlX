import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { verifyRequest, CosignerAuthError } from '@settlx/shared';
import { cosignerPost, CosignerRefused } from './cosigner';

/**
 * A stand-in for services/cosigner/src/server.ts: it verifies the HMAC the
 * same way (full request target, raw body, one replay set) and answers as
 * `answer` says. Every request it sees is recorded.
 */
async function fakeCosigner(key: Buffer, answer: (body: any) => { status: number; json: object }) {
  const seen = new Set<string>();
  const got: Array<{ url: string; body: string; headers: IncomingHttpHeaders }> = [];
  const srv: Server = createServer(async (req, res) => {
    let s = '';
    for await (const c of req) s += c;
    got.push({ url: req.url!, body: s, headers: req.headers });
    const reply = (status: number, json: object) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    try {
      verifyRequest(key, 'POST', req.url!, s, req.headers as any, seen);
    } catch (e) {
      return reply(e instanceof CosignerAuthError ? 401 : 500, { error: 'unauthorised' });
    }
    const a = answer(JSON.parse(s));
    reply(a.status, a.json);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { base, got, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

test('signs the request and returns the body; a 403 becomes CosignerRefused with its reason', async () => {
  const key = randomBytes(32);
  const f = await fakeCosigner(key, (b) => (b.refuse ? { status: 403, json: { error: 'refill would overfill the hot wallet' } } : { status: 200, json: { ok: b.x } }));
  const env = { RAILS_COSIGNER_URL: f.base, RAILS_COSIGNER_HMAC_KEY: key.toString('hex') };
  try {
    await expect(cosignerPost('/v1/x', { x: 7 }, env)).resolves.toEqual({ ok: 7 });
    const refused = cosignerPost('/v1/x', { refuse: true }, env);
    await expect(refused).rejects.toBeInstanceOf(CosignerRefused);
    await expect(refused).rejects.toThrow('refill would overfill the hot wallet');
  } finally {
    await f.close();
  }
});

test('amounts travel as decimal strings, the way the co-signer parses them', async () => {
  const key = randomBytes(32);
  const f = await fakeCosigner(key, () => ({ status: 200, json: { signature: '0xabc' } }));
  try {
    await cosignerPost('/v1/sepolia/transfer-signature', { amount: 12_345_678_901_234_567_890n },
      { RAILS_COSIGNER_URL: f.base, RAILS_COSIGNER_HMAC_KEY: key.toString('hex') });
    expect(JSON.parse(f.got[0].body)).toEqual({ amount: '12345678901234567890' });
    expect(f.got[0].url).toBe('/v1/sepolia/transfer-signature');
  } finally {
    await f.close();
  }
});

test('a base URL with a trailing slash still signs the exact target the server sees', async () => {
  const key = randomBytes(32);
  const f = await fakeCosigner(key, () => ({ status: 200, json: { ok: true } }));
  try {
    await expect(cosignerPost('/v1/x', {}, { RAILS_COSIGNER_URL: `${f.base}/`, RAILS_COSIGNER_HMAC_KEY: key.toString('hex') }))
      .resolves.toEqual({ ok: true });
    expect(f.got[0].url).toBe('/v1/x');
  } finally {
    await f.close();
  }
});

test('a wrong key, a server error or a bad request is a plain Error, never a refusal, and is never retried', async () => {
  const key = randomBytes(32);
  const f = await fakeCosigner(key, (b) => ({ status: b.status, json: { error: b.status === 400 ? 'bad salt' : 'internal' } }));
  try {
    const wrongKey = cosignerPost('/v1/x', { status: 200 }, { RAILS_COSIGNER_URL: f.base, RAILS_COSIGNER_HMAC_KEY: randomBytes(32).toString('hex') });
    await expect(wrongKey).rejects.toThrow(/HTTP 401/);
    await expect(wrongKey).rejects.not.toBeInstanceOf(CosignerRefused);
    const env = { RAILS_COSIGNER_URL: f.base, RAILS_COSIGNER_HMAC_KEY: key.toString('hex') };
    await expect(cosignerPost('/v1/x', { status: 500 }, env)).rejects.toThrow(/HTTP 500/);
    await expect(cosignerPost('/v1/x', { status: 400 }, env)).rejects.toThrow(/HTTP 400: bad salt/);
    // One request per call: a co-signer that signed but answered badly is never asked twice.
    expect(f.got).toHaveLength(3);
  } finally {
    await f.close();
  }
});

test('without its settings it refuses to send anything', async () => {
  await expect(cosignerPost('/v1/x', {}, {})).rejects.toThrow(/RAILS_COSIGNER_URL and RAILS_COSIGNER_HMAC_KEY are required/);
  await expect(cosignerPost('/v1/x', {}, { RAILS_COSIGNER_URL: 'http://127.0.0.1:1', RAILS_COSIGNER_HMAC_KEY: 'not hex' }))
    .rejects.toThrow(/RAILS_COSIGNER_HMAC_KEY/);
});

test('the key never appears in an error', async () => {
  const key = randomBytes(32).toString('hex');
  const e: any = await cosignerPost('/v1/x', {}, { RAILS_COSIGNER_URL: 'http://127.0.0.1:1', RAILS_COSIGNER_HMAC_KEY: key }).catch((x) => x);
  // fetch's own TypeError comes from another realm under jest, so check the shape, not the class.
  expect(typeof e?.message).toBe('string');
  expect(String(e?.message) + String(e?.cause?.message ?? '')).not.toContain(key);
});
