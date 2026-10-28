import { mkdtempSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog, AuditBroken, AuditPoisoned, type AuditRecord } from './audit';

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
  expect(a.signedRefills('n').map((r) => [r.id, r.validUntil])).toEqual([['v:1', 99]]);
  expect(AuditLog.open((a as any).path).signedRefills('n')[0].validUntil).toBe(99);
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

test('signed refills carry their own line hash, and every record of a network can be read back', () => {
  const a = AuditLog.open(path());
  const h1 = a.append(rec({ id: 'v:1' }));
  const h2 = a.append(rec({ id: 'v:1' }));
  a.append(rec({ id: 'v:2', decision: 'refused: no' }));
  expect(a.signedRefills('n').map((r) => r.hash)).toEqual([h1, h2]);
  expect(a.records('n').map((r) => [r.id, r.decision])).toEqual([['v:1', 'signed'], ['v:1', 'signed'], ['v:2', 'refused: no']]);
});
