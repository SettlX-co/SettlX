import { fakeOutboxStore } from './fake-store.fixture';
import { BACKOFF_MS, MAX_ATTEMPTS, SENDING_LEASE_MS, enqueueEmail, readCaptured, runOutboxPass } from './outbox';
import { captureSender, type MailSender } from './sender';

const M = { kind: 'invite', to: 'ada@example.com', subject: 'S', text: 'T', html: '<p>T</p>' };
const T0 = new Date('2026-12-01T10:00:00Z');
const ok: MailSender = { send: async () => {} };
const failing = (msg = 'Resend refused the message: 500 internal_server_error'): MailSender => ({ send: async () => { throw new Error(msg); } });

describe('enqueueEmail', () => {
  it('queues a pending row and returns its id', async () => {
    const { store, rows } = fakeOutboxStore();
    const id = await enqueueEmail(store, M);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, status: 'PENDING', attempts: 0, kind: 'invite' });
  });
  it('returns the existing id for a repeated dedupeKey, without a second row', async () => {
    const { store, rows } = fakeOutboxStore();
    const a = await enqueueEmail(store, { ...M, dedupeKey: 'invite:1:0' });
    const b = await enqueueEmail(store, { ...M, dedupeKey: 'invite:1:0' });
    const c = await enqueueEmail(store, { ...M, dedupeKey: 'invite:1:1' });
    expect(b).toBe(a);
    expect(c).not.toBe(a);
    expect(rows).toHaveLength(2);
  });
  it('queues two rows when there is no dedupeKey', async () => {
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, M); await enqueueEmail(store, M);
    expect(rows).toHaveLength(2);
  });
});

describe('runOutboxPass', () => {
  it('sends a due row and marks it SENT', async () => {
    const { store, rows } = fakeOutboxStore();
    const sent: any[] = [];
    await enqueueEmail(store, M);
    const r = await runOutboxPass(store, { send: async (m) => { sent.push(m); } }, T0);
    expect(r).toEqual({ sent: 1, failed: 0, gaveUp: 0 });
    expect(sent).toEqual([{ to: M.to, subject: 'S', text: 'T', html: '<p>T</p>', idempotencyKey: rows[0].id }]);
    expect(rows[0]).toMatchObject({ status: 'SENT', attempts: 1, sentAt: T0, lastError: null });
    // a SENT row is never sent again
    expect(await runOutboxPass(store, ok, new Date(T0.getTime() + 1e9))).toEqual({ sent: 0, failed: 0, gaveUp: 0 });
  });

  it('retries a failure on the backoff schedule: 1 min, 5 min, 30 min, 2 h, then 6 h', async () => {
    expect(BACKOFF_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000]);
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, M);
    let now = T0;
    const waits: number[] = [];
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      const r = await runOutboxPass(store, failing(), now);
      expect(r).toEqual({ sent: 0, failed: 1, gaveUp: 0 });
      expect(rows[0].status).toBe('FAILED');
      expect(rows[0].attempts).toBe(i + 1);
      waits.push(rows[0].nextAttemptAt.getTime() - now.getTime());
      // not due a millisecond early
      expect(await runOutboxPass(store, ok, new Date(rows[0].nextAttemptAt.getTime() - 1))).toEqual({ sent: 0, failed: 0, gaveUp: 0 });
      now = rows[0].nextAttemptAt;
    }
    expect(waits).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 21_600_000, 21_600_000, 21_600_000]);
  });

  it('goes DEAD at the 8th failed attempt, logs EMAIL_FAILED without the address, and is never tried again', async () => {
    const { store, rows, audits } = fakeOutboxStore();
    await enqueueEmail(store, M);
    let now = T0;
    let last = { sent: 0, failed: 0, gaveUp: 0 };
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      last = await runOutboxPass(store, failing(), now);
      now = new Date(now.getTime() + 7 * 3600_000);
    }
    expect(last).toEqual({ sent: 0, failed: 0, gaveUp: 1 });
    expect(rows[0]).toMatchObject({ status: 'DEAD', attempts: 8 });
    expect(audits).toHaveLength(1);
    expect(audits[0].eventType).toBe('EMAIL_FAILED');
    expect(JSON.stringify(audits)).not.toContain('example.com');
    expect(await runOutboxPass(store, ok, new Date(now.getTime() + 1e10))).toEqual({ sent: 0, failed: 0, gaveUp: 0 });
  });

  it('a retry that then succeeds ends SENT', async () => {
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, M);
    await runOutboxPass(store, failing(), T0);
    const r = await runOutboxPass(store, ok, new Date(T0.getTime() + 60_000));
    expect(r.sent).toBe(1);
    expect(rows[0]).toMatchObject({ status: 'SENT', attempts: 2 });
  });

  it('never keeps an address in last_error, even when the sender error carries one', async () => {
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, M);
    await runOutboxPass(store, failing('mailbox ada@example.com rejected; also Bob.Smith+x@sub.mail.org'), T0);
    expect(rows[0].lastError).toBeTruthy();
    expect(rows[0].lastError).not.toContain('ada@example.com');
    expect(rows[0].lastError).not.toContain('@');
  });

  it('one row failing does not stop the next', async () => {
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, { ...M, subject: 'bad' });
    await enqueueEmail(store, { ...M, subject: 'good' });
    const s: MailSender = { send: async (m) => { if (m.subject === 'bad') throw new Error('x'); } };
    expect(await runOutboxPass(store, s, T0)).toEqual({ sent: 1, failed: 1, gaveUp: 0 });
    expect(rows.map((r) => r.status)).toEqual(['FAILED', 'SENT']);
  });

  it('with no transport (none) sends nothing and leaves rows PENDING with no attempt counted', async () => {
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, M);
    expect(await runOutboxPass(store, null, T0)).toEqual({ sent: 0, failed: 0, gaveUp: 0 });
    expect(rows[0]).toMatchObject({ status: 'PENDING', attempts: 0 });
  });
});

describe('capture mode', () => {
  it('marks rows SENT through the capture sender, and readCaptured returns them opened', async () => {
    const { store } = fakeOutboxStore();
    await enqueueEmail(store, M);
    await enqueueEmail(store, { ...M, kind: 'other', to: 'bob@example.com' });
    expect(await runOutboxPass(store, captureSender(), T0)).toEqual({ sent: 2, failed: 0, gaveUp: 0 });
    const all = await readCaptured(store);
    expect(all).toHaveLength(2);
    const invites = await readCaptured(store, 'invite');
    expect(invites).toHaveLength(1);
    expect(invites[0]).toMatchObject({ toEmail: 'ada@example.com', subject: 'S', textBody: 'T', htmlBody: '<p>T</p>', status: 'SENT' });
  });
});

describe('a send is never repeated for a bookkeeping failure', () => {
  const countingSender = () => {
    const sent: any[] = [];
    const sender: MailSender = { send: async (m) => { sent.push(m); } };
    return { sent, sender };
  };

  it('passes the outbox id as the idempotency key', async () => {
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, M);
    const { sent, sender } = countingSender();
    await runOutboxPass(store, sender, T0);
    expect(sent[0].idempotencyKey).toBe(rows[0].id);
  });

  it('claims a row before sending it: a row another process claimed is not sent', async () => {
    const { store, rows, hooks } = fakeOutboxStore();
    const id = await enqueueEmail(store, M);
    hooks.lostClaims.add(id);
    const { sent, sender } = countingSender();
    expect(await runOutboxPass(store, sender, T0)).toEqual({ sent: 0, failed: 0, gaveUp: 0 });
    expect(sent).toHaveLength(0);
    expect(rows[0].attempts).toBe(0);
  });

  it('holds the row SENDING while it is sent', async () => {
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, M);
    let during: string | undefined;
    await runOutboxPass(store, { send: async () => { during = rows[0].status; } }, T0);
    expect(during).toBe('SENDING');
  });

  it('when the SENT write fails after Resend accepted, sends once, logs by id only, keeps going, and leaves the row SENDING', async () => {
    const { store, rows, hooks } = fakeOutboxStore();
    await enqueueEmail(store, { ...M, subject: 'first' });
    await enqueueEmail(store, { ...M, subject: 'second', to: 'bob@example.com' });
    hooks.failUpdate = (id, patch) => id === rows[0].id && patch.status === 'SENT';
    const { sent, sender } = countingSender();
    const logs: string[] = [];
    const r = await runOutboxPass(store, sender, T0, { log: (m, d) => logs.push(`${m} ${JSON.stringify(d)}`) });
    expect(r).toEqual({ sent: 2, failed: 0, gaveUp: 0 });
    expect(sent.map((m) => m.subject)).toEqual(['first', 'second']);
    expect(rows[0].status).toBe('SENDING');
    expect(rows[1].status).toBe('SENT');
    expect(logs.join('\n')).toContain(rows[0].id);
    expect(logs.join('\n')).not.toContain('example.com');

    // not sent again for as long as the lease runs, however often the pass runs
    for (const minutes of [0, 1, 5, 9]) {
      await runOutboxPass(store, sender, new Date(T0.getTime() + minutes * 60_000));
    }
    expect(sent).toHaveLength(2);
  });

  it('a row stuck in SENDING past the 10 minute lease is sent again, with the same idempotency key', async () => {
    expect(SENDING_LEASE_MS).toBe(600_000);
    const { store, rows, hooks } = fakeOutboxStore();
    await enqueueEmail(store, M);
    hooks.failUpdate = (_id, patch) => patch.status === 'SENT';
    const { sent, sender } = countingSender();
    await runOutboxPass(store, sender, T0);
    hooks.failUpdate = () => false;
    expect(await runOutboxPass(store, sender, new Date(T0.getTime() + SENDING_LEASE_MS - 1))).toEqual({ sent: 0, failed: 0, gaveUp: 0 });
    expect(await runOutboxPass(store, sender, new Date(T0.getTime() + SENDING_LEASE_MS))).toEqual({ sent: 1, failed: 0, gaveUp: 0 });
    expect(sent).toHaveLength(2);
    expect(sent[1].idempotencyKey).toBe(sent[0].idempotencyKey);
    expect(rows[0].status).toBe('SENT');
  });

  it('a failure to record a failure does not abort the pass', async () => {
    const { store, rows, hooks } = fakeOutboxStore();
    await enqueueEmail(store, { ...M, subject: 'bad' });
    await enqueueEmail(store, { ...M, subject: 'good' });
    hooks.failUpdate = (id, patch) => id === rows[0].id && patch.status === 'FAILED';
    const logs: string[] = [];
    const s: MailSender = { send: async (m) => { if (m.subject === 'bad') throw new Error('x'); } };
    const r = await runOutboxPass(store, s, T0, { log: (m) => logs.push(m) });
    expect(r.sent).toBe(1);
    expect(rows[1].status).toBe('SENT');
    expect(rows[0].status).toBe('SENDING');
    expect(logs.length).toBeGreaterThan(0);
  });

  it('a failing EMAIL_FAILED audit does not abort the pass and the row is still DEAD', async () => {
    const { store, rows, hooks } = fakeOutboxStore();
    await enqueueEmail(store, M);
    rows[0].attempts = MAX_ATTEMPTS - 1;
    hooks.failAudit = true;
    await enqueueEmail(store, { ...M, subject: 'next' });
    const s: MailSender = { send: async (m) => { if (m.subject === 'S') throw new Error('x'); } };
    expect(await runOutboxPass(store, s, T0)).toEqual({ sent: 1, failed: 0, gaveUp: 1 });
    expect(rows[0].status).toBe('DEAD');
    expect(rows[1].status).toBe('SENT');
  });
});

describe('what stays at rest once a row is SENT', () => {
  it('under Resend the sealed address, subject and bodies are blanked and the rest kept', async () => {
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, { ...M, dedupeKey: 'invite:1:0' });
    await runOutboxPass(store, ok, T0, { blankOnSent: true });
    expect(rows[0]).toMatchObject({
      status: 'SENT', kind: 'invite', dedupeKey: 'invite:1:0', sentAt: T0, toEmail: '', subject: '', textBody: '', htmlBody: '',
    });
  });
  it('in capture mode they are kept, readCaptured needs them', async () => {
    const { store, rows } = fakeOutboxStore();
    await enqueueEmail(store, M);
    await runOutboxPass(store, captureSender(), T0);
    expect(rows[0]).toMatchObject({ status: 'SENT', toEmail: M.to, textBody: 'T' });
  });
});
