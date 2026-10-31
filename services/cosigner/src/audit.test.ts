import * as fs from 'node:fs';
import { mkdtempSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';

// node:fs cannot be spied on in place: writeSync is wrapped so one test can make it write short.
jest.mock('node:fs', () => {
  const real = jest.requireActual('node:fs');
  return { ...real, writeSync: jest.fn((...args: unknown[]) => real.writeSync(...args)) };
});
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog, AuditBroken, AuditPoisoned, REFUSAL_WINDOW_MS, type AuditRecord } from './audit';

const path = () => join(mkdtempSync(join(tmpdir(), 'cosig-')), 'audit.jsonl');
const rec = (p: Partial<AuditRecord> = {}): AuditRecord => ({
  at: 1, network: 'n', kind: 'evm', reason: 'REFILL', vault: 'v', to: 't', amount: '5', id: 'i1', decision: 'signed', ...p,
});

test('records chain and survive a reopen', () => {
  const p = path();
  const a = AuditLog.open(p);
  a.append({ at: 1, network: 'n', kind: 'evm', reason: 'REFILL', vault: 'v', to: 't', amount: '5', id: 'i1', decision: 'signed' });
  a.append({ at: 2, network: 'n', kind: 'evm', reason: 'ROTATION', vault: 'v', to: 't', amount: '7', id: 'i2', decision: 'signed' });
  const b = AuditLog.open(p);
  expect(b.signedSince('n', 0)).toBe(5n);
  expect([...b.proposalsSigned('n')]).toEqual(['i1', 'i2']);
});

test('a tampered line is refused at open', () => {
  const p = path();
  const a = AuditLog.open(p);
  a.append({ at: 1, network: 'n', kind: 'evm', reason: 'REFILL', vault: 'v', to: 't', amount: '5', id: 'i1', decision: 'signed' });
  writeFileSync(p, readFileSync(p, 'utf8').replace('"5"', '"1"'));
  expect(() => AuditLog.open(p)).toThrow(AuditBroken);
});

test('refused requests are logged but do not count', () => {
  const a = AuditLog.open(path());
  a.append({ at: 1, network: 'n', kind: 'evm', reason: 'REFILL', vault: 'v', to: 't', amount: '9', id: 'i', decision: 'refused: x' });
  expect(a.signedSince('n', 0)).toBe(0n);
  expect(a.proposalsSigned('n').size).toBe(0);
});

test('a deleted line in the middle is refused at open', () => {
  const p = path();
  const a = AuditLog.open(p);
  a.append(rec({ id: 'i1' }));
  a.append(rec({ id: 'i2' }));
  a.append(rec({ id: 'i3' }));
  const lines = readFileSync(p, 'utf8').split('\n');
  writeFileSync(p, [lines[0], lines[2], ''].join('\n'));
  expect(() => AuditLog.open(p)).toThrow(AuditBroken);
});

test('a re-hashed line still breaks the chain at the next line', () => {
  const p = path();
  const a = AuditLog.open(p);
  a.append(rec({ id: 'i1', amount: '5' }));
  a.append(rec({ id: 'i2', amount: '6' }));
  const [first, second] = readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // Someone who edits a line and recomputes its own hash still cannot fix the next line's `prev`.
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  const { prev, hash: _h, ...body } = first;
  body.amount = '1';
  const rehashed = { ...body, prev, hash: createHash('sha256').update(prev + JSON.stringify(body)).digest('hex') };
  writeFileSync(p, `${JSON.stringify(rehashed)}\n${JSON.stringify(second)}\n`);
  expect(() => AuditLog.open(p)).toThrow(AuditBroken);
});

test('a torn or garbage line is refused as broken, not as a JSON error', () => {
  const p = path();
  AuditLog.open(p).append(rec());
  appendFileSync(p, '{"at":2,"netw');
  expect(() => AuditLog.open(p)).toThrow(AuditBroken);
});

test('the 24 h total counts signed refills only, per network, inside the window', () => {
  const a = AuditLog.open(path());
  a.append(rec({ at: 100, amount: '5', id: 'a' }));
  a.append(rec({ at: 200, amount: '7', id: 'b' }));
  a.append(rec({ at: 200, amount: '50', id: 'c', reason: 'ROTATION' }));
  a.append(rec({ at: 200, amount: '11', id: 'd', network: 'other' }));
  expect(a.signedSince('n', 150)).toBe(7n);
  expect(a.signedSince('n', 0)).toBe(12n);
  expect(a.signedSince('other', 0)).toBe(11n);
});

test('signed refills are listed with what is needed to check them on chain', () => {
  const a = AuditLog.open(path());
  a.append(rec({ id: 'v:1', validUntil: 99 }));
  a.append(rec({ id: 'v:2', reason: 'SPREAD' }));
  a.append(rec({ id: 'v:3', decision: 'refused: no' }));
  expect(a.openRefills('n').map((r) => [r.id, r.validUntil])).toEqual([['v:1', 99]]);
  expect(AuditLog.open((a as any).path).openRefills('n')[0].validUntil).toBe(99);
});

test('a settled refill is no longer open, but still counts toward the 24 h total; after a restart it is open until checked again', () => {
  const p = path();
  const a = AuditLog.open(p);
  const h1 = a.append(rec({ id: 'v:1', amount: '5' }));
  a.append(rec({ id: 'v:2', amount: '7' }));
  a.settle(h1);
  expect(a.openRefills('n').map((r) => r.id)).toEqual(['v:2']);
  expect(a.signedSince('n', 0)).toBe(12n);
  expect(AuditLog.open(p).openRefills('n').map((r) => r.id)).toEqual(['v:1', 'v:2']);
});

test('after a failed append the log is poisoned and refuses every further append until restart', () => {
  const { rmSync, mkdirSync } = require('node:fs') as typeof import('node:fs');
  const p = path();
  const a = AuditLog.open(p);
  a.append(rec({ id: 'i1' }));
  rmSync(p);
  mkdirSync(p); // the path is now a directory: the next write fails
  expect(() => a.append(rec({ id: 'i2' }))).toThrow();
  expect(a.isPoisoned()).toBe(true);
  rmSync(p, { recursive: true });
  expect(() => a.append(rec({ id: 'i3' }))).toThrow(AuditPoisoned); // even though the path would work again
  expect(a.proposalsSigned('n')).toEqual(new Set(['i1']));
});

const lines = (p: string) => readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('signed refills carry their own line hash, and every record is in the file', () => {
  const p = path();
  const a = AuditLog.open(p);
  const h1 = a.append(rec({ id: 'v:1' }));
  const h2 = a.append(rec({ id: 'v:1' }));
  a.append(rec({ id: 'v:2', decision: 'refused: no' }));
  expect(a.openRefills('n').map((r) => r.hash)).toEqual([h1, h2]);
  expect(lines(p).map((r) => [r.id, r.decision])).toEqual([['v:1', 'signed'], ['v:1', 'signed'], ['v:2', 'refused: no']]);
});

// Review rr2 M4: refusals cost the deal-engine host nothing and must not grow the log without bound.

test('10,000 refused requests write a handful of lines, and every refusal is counted in one of them', () => {
  const p = path();
  const a = AuditLog.open(p);
  a.append(rec({ id: 'v:1', amount: '5' }));
  // Two kinds of refusal, interleaved, one every 12 ms: two minutes of them.
  for (let i = 0; i < 10_000; i++) a.refuse(rec({ at: i * 12, id: `v:x${i}`, decision: i % 2 ? 'refused: zero amount' : 'refused: vault not listed' }));
  // One more of each a minute later carries what was suppressed since its last line.
  a.refuse(rec({ at: 10_000 * 12 + REFUSAL_WINDOW_MS, decision: 'refused: zero amount' }));
  a.refuse(rec({ at: 10_000 * 12 + REFUSAL_WINDOW_MS, decision: 'refused: vault not listed' }));
  const refused = lines(p).filter((l) => l.decision !== 'signed');
  expect(refused.length).toBeLessThanOrEqual(6);
  expect(refused.reduce((t, l) => t + l.count, 0)).toBe(10_002);
  expect(refused.every((l) => Number.isInteger(l.count) && l.count >= 1)).toBe(true);
  // The refusals are in the file, not in memory, and the chain still holds.
  expect(AuditLog.open(p).signedSince('n', 0)).toBe(5n);
});

// Review of task 4, I1: the 24 h window must not be trimmed against record times.
test('one record stamped in the future (a clock that jumped ahead) does not switch the 24 h total off, now or after a restart', () => {
  const p = path();
  const now = 1_800_000_000_000;
  const a = AuditLog.open(p);
  a.append(rec({ at: now - 1000, id: 'v:0', amount: '10' }));
  a.refuse(rec({ at: now + 7 * 24 * 3600 * 1000, decision: 'refused: zero amount' })); // the host clock, a week ahead, once
  a.append(rec({ at: now + 1000, id: 'v:1', amount: '10' }));
  a.append(rec({ at: now + 2000, id: 'v:2', amount: '10' }));
  const day = 24 * 3600 * 1000;
  expect(a.signedSince('n', now - day)).toBe(30n);
  expect(AuditLog.open(p).signedSince('n', now - day)).toBe(30n);
});

// Re-review of task 4: one call made while the host clock is far ahead must not drop anything.
test('a clock that reads 8 days ahead for one call and then comes back still gets the right 24 h total', () => {
  const a = AuditLog.open(path());
  const now = 1_800_000_000_000;
  const day = 24 * 3600 * 1000;
  a.append(rec({ at: now - 2000, id: 'v:1', amount: '10' }));
  a.append(rec({ at: now - 1000, id: 'v:2', amount: '7' }));
  a.append(rec({ at: now - 2 * day, id: 'v:old', amount: '100' })); // outside the window
  expect(a.signedSince('n', now - day)).toBe(17n);
  expect(a.signedSince('n', now + 8 * day - day)).toBe(0n); // while the clock is ahead: nothing in that window
  expect(a.signedSince('n', now - day)).toBe(17n); // the clock is back: the same total, in this process
});

test('a refusal of another network or reason is not suppressed by one of this kind, and the window survives a restart', () => {
  const p = path();
  const a = AuditLog.open(p);
  expect(a.refuse(rec({ at: 0, decision: 'refused: a' }))).not.toBeNull();
  expect(a.refuse(rec({ at: 1, decision: 'refused: b' }))).not.toBeNull();
  expect(a.refuse(rec({ at: 2, decision: 'refused: a', network: 'm' }))).not.toBeNull();
  expect(a.refuse(rec({ at: 3, decision: 'refused: a' }))).toBeNull();
  expect(AuditLog.open(p).refuse(rec({ at: 4, decision: 'refused: a' }))).toBeNull();
  expect(lines(p).map((l) => l.count)).toEqual([1, 1, 1]);
});

test('a log written before refusals were aggregated still opens, and its refusals do not count', () => {
  const p = path();
  // Lines exactly as the previous version wrote them: no `count` anywhere.
  let prev = '0'.repeat(64);
  const out: string[] = [];
  for (const r of [rec({ id: 'v:1' }), rec({ id: 'v:2', decision: 'refused: no' }), rec({ id: 'v:3', amount: '6' })]) {
    const hash = createHash('sha256').update(prev + JSON.stringify(r)).digest('hex');
    out.push(JSON.stringify({ ...r, prev, hash }));
    prev = hash;
  }
  writeFileSync(p, out.join('\n') + '\n');
  const a = AuditLog.open(p);
  expect(a.signedSince('n', 0)).toBe(11n);
  expect([...a.proposalsSigned('n')]).toEqual(['v:1', 'v:3']);
  a.refuse(rec({ at: 100_000, id: 'v:4', decision: 'refused: no' }));
  expect(AuditLog.open(p).openRefills('n').map((r) => r.id)).toEqual(['v:1', 'v:3']);
});

test('the log is read line by line across read buffers: a long file opens, a line longer than any record is refused', () => {
  const p = path();
  const a = AuditLog.open(p);
  for (let i = 0; i < 400; i++) a.append(rec({ id: `v:${i}`, to: '\u00e9'.repeat(100 + (i % 7)) })); // ~150 KiB, multi-byte text across chunk edges
  expect(AuditLog.open(p).proposalsSigned('n').size).toBe(400);
  appendFileSync(p, 'x'.repeat(70 * 1024));
  expect(() => AuditLog.open(p)).toThrow(/broken at line 401: longer than/);
});

test('a short write poisons the log and hands out no hash', () => {
  const p = path();
  const a = AuditLog.open(p);
  (fs.writeSync as unknown as jest.Mock).mockImplementationOnce(() => 10);
  expect(() => a.append(rec({ id: 'v:1' }))).toThrow(/short write: 10 of \d+ bytes/);
  expect(a.isPoisoned()).toBe(true);
  expect(() => a.append(rec({ id: 'v:2' }))).toThrow(AuditPoisoned);
  expect(a.proposalsSigned('n').size).toBe(0);
});
