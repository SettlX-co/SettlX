import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { DEDUPE_MS, MailSpool, mailContent, mailStep, smtpSender, type Mail } from './mail';
import { monitorPass } from './monitor';

const dir = mkdtempSync(join(tmpdir(), 'mail-'));
let n = 0;
const spoolPath = () => join(dir, `spool-${++n}`);
const clock = (start = 1_000_000) => { let t = start; return { now: () => t, advance: (ms: number) => { t += ms; } }; };

test('a page is on disk the moment it is spooled, and survives a restart', () => {
  const p = spoolPath();
  const s = MailSpool.open(p);
  s.add('Stellar vault C1 proposed 5 to C2', false);
  s.add('Stellar vault C1 cancelled id=ab', true);
  expect(readFileSync(p, 'utf8').trim().split('\n')).toHaveLength(2);
  const again = MailSpool.open(p);
  expect(again.size).toBe(2);
});

test('the drain sends oldest first, one email per page, and empties the spool', async () => {
  const p = spoolPath();
  const s = MailSpool.open(p);
  s.add('first', false); s.add('second', true);
  const sent: Mail[] = [];
  expect(await s.drain(async (m) => { sent.push(m); })).toEqual({ sent: 2, left: 0, error: null });
  expect(sent.map((m) => [m.text, m.urgent])).toEqual([['first', false], ['second', true]]);
  expect(MailSpool.open(p).size).toBe(0);
});

test('a failed send keeps that page and every later one, in order, for the next drain', async () => {
  const p = spoolPath();
  const s = MailSpool.open(p);
  s.add('a', false); s.add('b', false); s.add('c', false);
  let calls = 0;
  const r = await s.drain(async (m) => { if (++calls === 2) throw new Error('smtp down'); void m; });
  expect(r).toEqual({ sent: 1, left: 2, error: 'smtp down' });
  const order: string[] = [];
  await MailSpool.open(p).drain(async (m) => { order.push(m.text); });
  expect(order).toEqual(['b', 'c']);
});

test('a page the watch repeats (its webhook post failed) is spooled once, pending or recently sent', async () => {
  const c = clock();
  const s = MailSpool.open(spoolPath(), c.now);
  s.add('vault proposed (tx 1)', false);
  s.add('vault proposed (tx 1)', false);
  expect(s.size).toBe(1);
  await s.drain(async () => {});
  s.add('vault proposed (tx 1)', false);
  expect(s.size).toBe(0);
  // The same words at another priority are another page.
  s.add('vault proposed (tx 1)', true);
  expect(s.size).toBe(1);
  await s.drain(async () => {});
  c.advance(DEDUPE_MS + 1);
  s.add('vault proposed (tx 1)', false);
  expect(s.size).toBe(1);
});

test('pages spooled while a drain is sending are kept for the next one', async () => {
  const s = MailSpool.open(spoolPath());
  s.add('one', false);
  await s.drain(async () => { s.add('two', false); });
  expect(s.size).toBe(1);
});

test('an unreadable spool line is skipped, not fatal', () => {
  const p = spoolPath();
  writeFileSync(p, '{not json\n' + JSON.stringify({ id: 'x', key: 'k', at: 1, urgent: true, text: 'kept' }) + '\n');
  const err = jest.spyOn(console, 'error').mockImplementation(() => {});
  expect(MailSpool.open(p).size).toBe(1);
  err.mockRestore();
});

test('the email says what the page says, marks urgency, and says where it came from', () => {
  const m: Mail = { id: 'i', key: 'k', at: Date.UTC(2026, 10, 13, 9), urgent: true, text: 'Stellar vault C1 cancelled id=ab' };
  const { subject, text } = mailContent(m, 'cosigner-1');
  expect(subject).toBe('[SettlX custody] URGENT Stellar vault C1 cancelled id=ab');
  expect(text).toContain('Stellar vault C1 cancelled id=ab');
  expect(text).toContain('cosigner-1 at 2026-11-13T09:00:00.000Z');
  const long = mailContent({ ...m, urgent: false, text: 'x'.repeat(500) }, 'h').subject;
  expect(long.startsWith('[SettlX custody] x')).toBe(true);
  expect(long.length).toBeLessThan(170);
});

test('a long page keeps every address whole in the body, and its subject shortens them instead of cutting one in half', () => {
  const text = 'Sepolia: vault 0xBaD285724A7c51637568FB479c37db4134089894 received 60 USDC (60000000 base units) from the escrow '
    + '0x27f8def4aF172001fa70434f287646C064F184Cb. Routine: no action needed. '
    + '(tx 0x0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d714af)';
  const { subject, text: body } = mailContent({ id: 'i', key: 'k', at: 0, urgent: false, text }, 'h');
  expect(subject).toBe('[SettlX custody] Sepolia: vault 0xBaD2…9894 received 60 USDC (60000000 base units) from the escrow 0x27f8…84Cb. Routine: no action needed. (tx 0x0a1b…14af)');
  expect(body).toContain(text); // the body is the page as it was
  const stellar = 'Stellar: vault CACQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQKBIFAUCQLC2U received 1 USDC from the hot wallet GABSUGKA7JISVNREBKB76K565OBWPTWCNBXR4HIIGOPCHG4ATB5WYDPM.';
  expect(mailContent({ id: 'i', key: 'k', at: 0, urgent: true, text: stellar }, 'h').subject)
    .toBe('[SettlX custody] URGENT Stellar: vault CACQK…LC2U received 1 USDC from the hot wallet GABSU…YDPM.');
  // Only the first line is the subject; a very long one is still cut at the limit, never mid-address for an address that fits before it.
  const proposal = `Sepolia: vault 0x0307097918D8836F4C35C91a237F0266ff29d778 proposed to move 3 USDC (3000000 base units) to the payout wallet 0xaEaB1Cb71738da4052f6c49CfAdfc3b6b572c76C. `
    + 'It runs at 2026-11-26 16:12:48 UTC unless it is cancelled before then. Co-signed by us: yes. Routine: no action needed. (proposal id 0xb0db, tx 0x4939)';
  const s = mailContent({ id: 'i', key: 'k', at: 0, urgent: false, text: proposal }, 'h').subject;
  expect(s.startsWith('[SettlX custody] Sepolia: vault 0x0307…d778 proposed to move 3 USDC (3000000 base units) to the payout wallet 0xaEaB…c76C. It runs at')).toBe(true);
  expect(s.length).toBeLessThan(170);
});

describe('the mail step', () => {
  const quiet = () => jest.spyOn(console, 'error').mockImplementation(() => {});

  test('pages the webhook once when emails fail past the grace period, and once when they flow again', async () => {
    const err = quiet();
    const c = clock();
    const s = MailSpool.open(spoolPath(), c.now);
    s.add('proposed', false);
    let down = true;
    const notices: string[] = [];
    const step = mailStep(s, async () => { if (down) throw new Error('535 auth failed'); }, async (t) => { notices.push(t); }, 15 * 60_000, c.now);
    await step();
    c.advance(10 * 60_000); await step();
    expect(notices).toHaveLength(0);
    c.advance(6 * 60_000); await step();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('failing for 16 min (1 waiting): 535 auth failed');
    c.advance(60_000); await step();
    expect(notices).toHaveLength(1);
    down = false;
    await step();
    expect(notices).toHaveLength(2);
    expect(notices[1]).toBe('Co-signer alert emails are delivered again (1 sent late).');
    expect(s.size).toBe(0);
    await step();
    expect(notices).toHaveLength(2);
    err.mockRestore();
  });

  test('a short failure inside the grace period pages nothing', async () => {
    const err = quiet();
    const c = clock();
    const s = MailSpool.open(spoolPath(), c.now);
    s.add('p', false);
    let down = true;
    const notices: string[] = [];
    const step = mailStep(s, async () => { if (down) throw new Error('timeout'); }, async (t) => { notices.push(t); }, 15 * 60_000, c.now);
    await step(); c.advance(60_000); down = false; await step();
    expect(notices).toEqual([]);
    err.mockRestore();
  });

  test('a failure notice that cannot be posted is tried again on the next pass, and the step never throws', async () => {
    const err = quiet();
    const c = clock();
    const s = MailSpool.open(spoolPath(), c.now);
    s.add('p', false);
    let hookDown = true;
    const notices: string[] = [];
    const step = mailStep(s, async () => { throw new Error('smtp down'); },
      async (t) => { if (hookDown) throw new Error('hook down'); notices.push(t); }, 0, c.now);
    await expect(step()).resolves.toBeUndefined();
    hookDown = false;
    await step();
    expect(notices).toHaveLength(1);
    err.mockRestore();
  });
});

test('the monitor pass runs the mail step after every watch, healthy or not, and its trouble never stops the heartbeat', async () => {
  const order: string[] = [];
  let beats = 0;
  const watch = (ok: boolean) => async () => { order.push('watch'); return ok; };
  await monitorPass([watch(true)], async () => { beats++; }, async () => { order.push('mail'); });
  expect(order).toEqual(['watch', 'mail']);
  expect(beats).toBe(1);
  order.length = 0;
  await monitorPass([watch(false)], async () => { beats++; }, async () => { order.push('mail'); });
  expect(order).toEqual(['watch', 'mail']);
  expect(beats).toBe(1);
  const err = jest.spyOn(console, 'error').mockImplementation(() => {});
  await monitorPass([watch(true)], async () => { beats++; }, async () => { throw new Error('boom'); });
  expect(beats).toBe(2);
  err.mockRestore();
});

test('smtpSender delivers one email per page over SMTP, to every recipient, urgent ones flagged high priority', async () => {
  const got: { rcpt: string[]; data: string }[] = [];
  const server = createServer((sock) => {
    let buf = ''; let inData = false; let cur = { rcpt: [] as string[], data: '' };
    sock.write('220 test ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; got.push(cur); cur = { rcpt: [], data: '' }; sock.write('250 queued\r\n'); }
          else cur.data += line + '\n';
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250 test\r\n');
        else if (cmd === 'MAIL') sock.write('250 ok\r\n');
        else if (cmd === 'RCPT') { cur.rcpt.push(line.replace(/^.*<(.*)>.*$/, '$1')); sock.write('250 ok\r\n'); }
        else if (cmd === 'DATA') { inData = true; sock.write('354 go\r\n'); }
        else if (cmd === 'QUIT') { sock.end('221 bye\r\n'); }
        else sock.write('250 ok\r\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    const send = smtpSender({ smtpUrl: `smtp://127.0.0.1:${port}/?ignoreTLS=true`, from: 'SettlX co-signer <cosigner@settlx.invalid>',
      to: ['custody@settlx.invalid', 'ops@settlx.invalid'] });
    const s = MailSpool.open(spoolPath());
    s.add('Stellar vault C1 proposed 5 to C2, runs at 2026-11-14T09:00:00.000Z', false);
    s.add('Stellar vault C1 cancelled id=ab', true);
    expect(await s.drain(send)).toEqual({ sent: 2, left: 0, error: null });
    expect(got).toHaveLength(2);
    expect(got[0].rcpt).toEqual(['custody@settlx.invalid', 'ops@settlx.invalid']);
    expect(got[0].data).toContain('Subject: [SettlX custody] Stellar vault C1 proposed 5 to C2');
    expect(got[1].data).toContain('Subject: [SettlX custody] URGENT Stellar vault C1 cancelled id=ab');
    expect(got[1].data).toMatch(/X-Priority: 1/);
    expect(got[0].data).not.toMatch(/X-Priority: 1/);
  } finally {
    server.close();
  }
});
