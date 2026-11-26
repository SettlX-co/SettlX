import { fakeOutboxStore } from './fake-store.fixture';
import { enqueueEmail } from './outbox';
import { mailSenderFor, mailTick, startMail } from './runtime';

const M = { kind: 'invite', to: 'ada@example.com', subject: 'S', text: 'T', html: '<p>T</p>' };

describe('mailSenderFor', () => {
  it('is null for none, a no-op for capture and a Resend sender for a key', () => {
    expect(mailSenderFor({ transport: 'none', from: 'f' })).toBeNull();
    expect(mailSenderFor({ transport: 'capture', from: 'f' })).not.toBeNull();
    expect(mailSenderFor({ transport: 'resend', apiKey: 'k', from: 'f' })).not.toBeNull();
  });
});

describe('mailTick', () => {
  it('capture marks queued rows SENT; none leaves them PENDING', async () => {
    const a = fakeOutboxStore();
    await enqueueEmail(a.store, M);
    await mailTick(a.store, { transport: 'capture', from: 'f' }, () => {});
    expect(a.rows[0].status).toBe('SENT');

    const b = fakeOutboxStore();
    await enqueueEmail(b.store, M);
    await mailTick(b.store, { transport: 'none', from: 'f' }, () => {});
    expect(b.rows[0].status).toBe('PENDING');
  });

  it('logs counts only, never an address', async () => {
    const { store } = fakeOutboxStore();
    await enqueueEmail(store, M);
    const logs: string[] = [];
    await mailTick(store, { transport: 'capture', from: 'f' }, (m, d) => logs.push(`${m} ${JSON.stringify(d)}`));
    expect(logs.join('\n')).toMatch(/sent/);
    expect(logs.join('\n')).not.toContain('example.com');
  });
});

describe('mailTick sweeps invitation tokens', () => {
  it('blanks the sealed tokens of ended invitations with each pass, whatever the transport, and a sweep failure fails nothing', async () => {
    for (const transport of ['none', 'capture'] as const) {
      const { store } = fakeOutboxStore();
      const sweep = jest.fn(async () => undefined);
      await mailTick({ ...store, sweepInviteMailTokens: sweep }, { transport, from: 'f' }, () => {});
      expect(sweep).toHaveBeenCalledTimes(1);
    }
    const { store } = fakeOutboxStore();
    const logs: string[] = [];
    await expect(mailTick({ ...store, sweepInviteMailTokens: async () => { throw new Error('db down for ada@example.com'); } },
      { transport: 'none', from: 'f' }, (m, d) => logs.push(`${m} ${JSON.stringify(d)}`))).resolves.toBeUndefined();
    expect(logs.join(' ')).toMatch(/sweep failed/);
    expect(logs.join(' ')).not.toContain('example.com');
  });
});

describe('startMail', () => {
  it('starts a pass that runs now and stops with the timer, and says which transport it uses', async () => {
    jest.useFakeTimers();
    try {
      const { store, rows } = fakeOutboxStore();
      await enqueueEmail(store, M);
      const logs: string[] = [];
      const stop = startMail(store, (m) => logs.push(m), { MAIL_TRANSPORT: 'capture' });
      await jest.advanceTimersByTimeAsync(0);
      expect(rows[0].status).toBe('SENT');
      expect(logs.join('\n')).toMatch(/capture/);
      stop();
    } finally { jest.useRealTimers(); }
  });

  it('with no key and no capture it still starts, and says mail is waiting', async () => {
    jest.useFakeTimers();
    try {
      const { store, rows } = fakeOutboxStore();
      await enqueueEmail(store, M);
      const logs: string[] = [];
      const stop = startMail(store, (m) => logs.push(m), {});
      await jest.advanceTimersByTimeAsync(0);
      expect(rows[0].status).toBe('PENDING');
      expect(logs.join('\n')).toMatch(/RESEND_API_KEY/);
      stop();
    } finally { jest.useRealTimers(); }
  });
});

describe('mailTick under Resend', () => {
  it('blanks the sealed address and bodies of a row once Resend has it', async () => {
    const spy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, json: async () => ({}) } as any);
    try {
      const { store, rows } = fakeOutboxStore();
      await enqueueEmail(store, M);
      await mailTick(store, { transport: 'resend', apiKey: 'k', from: 'f' }, () => {});
      expect(spy).toHaveBeenCalledTimes(1);
      expect(rows[0]).toMatchObject({ status: 'SENT', toEmail: '', subject: '', textBody: '', htmlBody: '' });
    } finally { spy.mockRestore(); }
  });
});
