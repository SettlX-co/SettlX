import { captureSender, mailConfig, resendSender } from './sender';

const MSG = { to: 'ada@example.com', subject: 'Hello', text: 'plain', html: '<p>plain</p>' };
const KEY = 're_test_key_123';

function fakeFetch(res: { status: number; body?: unknown }) {
  const calls: Array<{ url: string; init: any }> = [];
  const f = (async (url: string, init: any) => {
    calls.push({ url, init });
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json: async () => res.body ?? {} } as any;
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('mailConfig', () => {
  it('uses Resend when a key is set', () => {
    expect(mailConfig({ RESEND_API_KEY: KEY })).toEqual({ transport: 'resend', apiKey: KEY, from: 'SettlX <no-reply@settlx.co>' });
  });
  it('takes the sender from MAIL_FROM', () => {
    expect(mailConfig({ RESEND_API_KEY: KEY, MAIL_FROM: 'X <x@y.co>' }).from).toBe('X <x@y.co>');
  });
  it('is capture when asked, even beside a key (the devnet never posts)', () => {
    expect(mailConfig({ MAIL_TRANSPORT: 'capture', RESEND_API_KEY: KEY }).transport).toBe('capture');
    expect(mailConfig({ MAIL_TRANSPORT: 'capture' }).apiKey).toBeUndefined();
  });
  it('is none with neither', () => {
    expect(mailConfig({})).toEqual({ transport: 'none', from: 'SettlX <no-reply@settlx.co>' });
    expect(mailConfig({ RESEND_API_KEY: '  ' }).transport).toBe('none');
  });
});

describe('resendSender', () => {
  it('posts the message with the bearer key', async () => {
    const { f, calls } = fakeFetch({ status: 200, body: { id: 'x' } });
    await resendSender({ transport: 'resend', apiKey: KEY, from: 'S <s@settlx.co>' }, f).send(MSG);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.resend.com/emails');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(calls[0].init.body)).toEqual({
      from: 'S <s@settlx.co>', to: ['ada@example.com'], subject: 'Hello', text: 'plain', html: '<p>plain</p>',
    });
  });

  it('throws on a 422 with the status and Resend error name, never the key or the address', async () => {
    const { f } = fakeFetch({ status: 422, body: { name: 'validation_error', message: `bad address ada@example.com key ${KEY}` } });
    const err = await resendSender({ transport: 'resend', apiKey: KEY, from: 'S <s@settlx.co>' }, f).send(MSG).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('422');
    expect(err.message).toContain('validation_error');
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain('ada@example.com');
    expect(err.message).not.toContain('example.com');
  });

  it('throws on a refusal whose body is not JSON', async () => {
    const f = (async () => ({ ok: false, status: 502, json: async () => { throw new Error('not json'); } })) as unknown as typeof fetch;
    const err = await resendSender({ transport: 'resend', apiKey: KEY, from: 'S <s@settlx.co>' }, f).send(MSG).catch((e) => e);
    expect(err.message).toContain('502');
  });

  it('throws on a network error without the key or the address, even when the cause names them', async () => {
    const f = (async () => { throw new Error(`connect ECONNRESET for ${MSG.to} with ${KEY}`); }) as unknown as typeof fetch;
    const err = await resendSender({ transport: 'resend', apiKey: KEY, from: 'S <s@settlx.co>' }, f).send(MSG).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toContain(KEY);
    expect(err.message).not.toContain('ada@example.com');
    expect(err.message.length).toBeGreaterThan(0);
  });

  it('refuses to be built without a key', () => {
    expect(() => resendSender({ transport: 'resend', from: 'S <s@settlx.co>' })).toThrow();
  });
});

describe('captureSender', () => {
  it('sends nothing and does not throw', async () => {
    await expect(captureSender().send(MSG)).resolves.toBeUndefined();
  });
});
