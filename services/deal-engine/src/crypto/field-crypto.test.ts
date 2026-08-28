import { randomBytes } from 'node:crypto';
import {
  LocalKeyService,
  blindIndex,
  pepperPassword,
  tokenDigest,
  digestEquals,
  type KeyScope,
} from './key-service';
import {
  encryptField,
  decryptField,
  encryptJson,
  decryptJson,
  encryptRow,
  decryptRow,
  isEncrypted,
  type FieldContext,
} from './field-crypto';

const keys = new LocalKeyService(randomBytes(32));
const DEAL: KeyScope = { kind: 'deal', id: 'deal-1' };
const OTHER_DEAL: KeyScope = { kind: 'deal', id: 'deal-2' };
const USER: KeyScope = { kind: 'user', id: 'deal-1' }; // same id, different kind

const ctx = (over: Partial<FieldContext> = {}): FieldContext => ({
  scope: DEAL,
  table: 'milestones',
  column: 'description',
  rowId: 'row-1',
  ...over,
});

describe('LocalKeyService', () => {
  it('refuses a root key that is not 32 bytes', () => {
    expect(() => new LocalKeyService(randomBytes(16))).toThrow(/32 bytes/);
  });

  it('refuses to start without DATA_ROOT_KEY rather than falling back to a default', () => {
    const saved = process.env.DATA_ROOT_KEY;
    delete process.env.DATA_ROOT_KEY;
    try {
      expect(() => LocalKeyService.fromEnv()).toThrow(/is not set/);
    } finally {
      if (saved !== undefined) process.env.DATA_ROOT_KEY = saved;
    }
  });

  it('derives a stable key for a scope and different keys for different scopes', async () => {
    const a1 = await keys.dataKey(DEAL);
    const a2 = await keys.dataKey(DEAL);
    const b = await keys.dataKey(OTHER_DEAL);
    const u = await keys.dataKey(USER);

    expect(a1.equals(a2)).toBe(true);
    expect(a1.equals(b)).toBe(false);
    // Same id, different scope kind, must not collide.
    expect(a1.equals(u)).toBe(false);
  });

  it('keeps the blind-index and pepper keys distinct from data keys', async () => {
    const data = await keys.dataKey({ kind: 'global' });
    const bidx = await keys.blindIndexKey();
    const pepper = await keys.pepperKey();
    expect(bidx.equals(pepper)).toBe(false);
    expect(data.equals(bidx)).toBe(false);
    expect(data.equals(pepper)).toBe(false);
  });
});

describe('field encryption', () => {
  it('round-trips a value', async () => {
    const c = ctx();
    const enc = await encryptField(keys, c, 'Loading at Rotterdam — 4,400t milling wheat');
    expect(enc).not.toBeNull();
    expect(isEncrypted(enc)).toBe(true);
    expect(enc).not.toContain('Rotterdam');
    expect(await decryptField(keys, c, enc)).toBe('Loading at Rotterdam — 4,400t milling wheat');
  });

  it('preserves null rather than encrypting the string "null"', async () => {
    expect(await encryptField(keys, ctx(), null)).toBeNull();
    expect(await encryptField(keys, ctx(), undefined)).toBeNull();
    expect(await decryptField(keys, ctx(), null)).toBeNull();
  });

  it('round-trips an empty string, distinct from null', async () => {
    // AES-GCM of '' is a 0-byte ciphertext plus the 16-byte tag — the shortest
    // payload decryptField will ever legitimately see. A minimum-length check
    // off by one here rejects every empty-but-set field (e.g. a bank transfer
    // note left blank) as corrupt.
    const c = ctx();
    const enc = await encryptField(keys, c, '');
    expect(enc).not.toBeNull();
    expect(isEncrypted(enc)).toBe(true);
    expect(await decryptField(keys, c, enc)).toBe('');
  });

  it('produces different ciphertext each time for the same plaintext', async () => {
    const c = ctx();
    const a = await encryptField(keys, c, 'same');
    const b = await encryptField(keys, c, 'same');
    // Randomized, not deterministic: equal values must not be linkable by
    // comparing ciphertext. Determinism is opt-in, via blindIndex.
    expect(a).not.toBe(b);
    expect(await decryptField(keys, c, a)).toBe('same');
    expect(await decryptField(keys, c, b)).toBe('same');
  });

  it('handles unicode and long values', async () => {
    const c = ctx();
    const value = 'Отгрузка — 貨物検査 — ' + 'x'.repeat(10_000);
    expect(await decryptField(keys, c, await encryptField(keys, c, value))).toBe(value);
  });

  it('passes through legacy plaintext during a progressive backfill', async () => {
    expect(await decryptField(keys, ctx(), 'not yet migrated')).toBe('not yet migrated');
  });
});

// The AAD binding is the control that stops a ciphertext being relocated. Each
// of these would succeed if the context were not authenticated.
describe('context binding (AAD)', () => {
  const cases: Array<[string, Partial<FieldContext>]> = [
    ['a different deal', { scope: OTHER_DEAL }],
    ['a different table', { table: 'inspection_missions' }],
    ['a different column', { column: 'dispute_reason' }],
    ['a different row', { rowId: 'row-2' }],
  ];

  it.each(cases)('refuses a ciphertext moved to %s', async (_label, over) => {
    const enc = await encryptField(keys, ctx(), 'confidential');
    await expect(decryptField(keys, ctx(over), enc)).rejects.toThrow();
  });

  it('refuses a tampered payload', async () => {
    const enc = (await encryptField(keys, ctx(), 'confidential'))!;
    const [v, iv, payload] = enc.split('.');
    const bytes = Buffer.from(payload, 'base64url');
    bytes[0] ^= 0xff;
    const tampered = `${v}.${iv}.${bytes.toString('base64url')}`;
    await expect(decryptField(keys, ctx(), tampered)).rejects.toThrow();
  });

  it('refuses a ciphertext from a different root key', async () => {
    const other = new LocalKeyService(randomBytes(32));
    const enc = await encryptField(other, ctx(), 'confidential');
    await expect(decryptField(keys, ctx(), enc)).rejects.toThrow();
  });

  it('rejects a malformed stored value', async () => {
    await expect(decryptField(keys, ctx(), 'v1.only-two-parts')).rejects.toThrow(/malformed/);
    await expect(decryptField(keys, ctx(), 'v1.AAAA.AAAA')).rejects.toThrow(/malformed/);
  });
});

describe('json fields', () => {
  it('round-trips the inspection photos payload including coordinates', async () => {
    const c = ctx({ table: 'inspection_missions', column: 'photos' });
    // lat/lng pinpoint the berth or warehouse where cargo was inspected — the
    // most revealing item in the row, and the one most easily overlooked.
    const photos = [
      { id: 'p1', filename: 'hold-3.jpg', sha256: 'abc', size: 12, at: '2026-08-01', lat: 51.9244, lng: 4.4777 },
    ];
    const enc = await encryptJson(keys, c, photos);
    expect(enc).not.toContain('51.9');
    expect(enc).not.toContain('hold-3');
    expect(await decryptJson(keys, c, enc)).toEqual(photos);
  });

  it('preserves null', async () => {
    const c = ctx({ column: 'payload' });
    expect(await encryptJson(keys, c, null)).toBeNull();
    expect(await decryptJson(keys, c, null)).toBeNull();
  });

  it('passes through a legacy jsonb value the driver already parsed', async () => {
    // Rows written before the migration come back as objects/arrays, not
    // strings. JSON.parse on those would throw.
    const c = ctx({ column: 'photos' });
    expect(await decryptJson(keys, c, [])).toEqual([]);
    expect(await decryptJson(keys, c, [{ id: 'p1' }])).toEqual([{ id: 'p1' }]);
    expect(await decryptJson(keys, c, { reason: 'legacy' })).toEqual({ reason: 'legacy' });
  });
});

describe('row helpers', () => {
  it('round-trips several columns under one scope', async () => {
    const base = { scope: DEAL, table: 'milestones', rowId: 'm-1' };
    const plain = { title: 'Loading', description: 'FOB Rotterdam', disputeReason: null };
    const enc = await encryptRow(keys, base, plain);

    expect(enc.title).not.toBe('Loading');
    expect(enc.disputeReason).toBeNull();
    expect(await decryptRow(keys, base, enc)).toEqual(plain);
  });

  it('binds each column separately, so columns cannot be swapped', async () => {
    const base = { scope: DEAL, table: 'milestones', rowId: 'm-1' };
    const enc = await encryptRow(keys, base, { title: 'A', description: 'B' });
    // Feeding title's ciphertext in as description must fail.
    await expect(
      decryptRow(keys, base, { title: enc.description, description: enc.title }),
    ).rejects.toThrow();
  });
});

describe('blind index', () => {
  it('is stable, so a unique constraint and equality lookup still work', async () => {
    expect(await blindIndex(keys, 'buyer@acme.test')).toBe(await blindIndex(keys, 'buyer@acme.test'));
  });

  it('normalises case and whitespace for emails', async () => {
    expect(await blindIndex(keys, '  Buyer@Acme.test ')).toBe(await blindIndex(keys, 'buyer@acme.test'));
  });

  it('preserves case in exact mode, so Stellar addresses do not collide', async () => {
    const a = 'GAUECBXI7JKP2NGAMGCOI3A3WWCKYHYU6ZPLG36WEQK6UHNTQBCEO4OI';
    expect(await blindIndex(keys, a, 'exact')).not.toBe(await blindIndex(keys, a.toLowerCase(), 'exact'));
  });

  it('reveals nothing of the plaintext and differs per value', async () => {
    const idx = await blindIndex(keys, 'buyer@acme.test');
    expect(idx).toMatch(/^[0-9a-f]{64}$/);
    expect(idx).not.toContain('acme');
    expect(idx).not.toBe(await blindIndex(keys, 'seller@acme.test'));
  });

  it('differs under a different key, so indexes are not portable between deployments', async () => {
    const other = new LocalKeyService(randomBytes(32));
    expect(await blindIndex(keys, 'buyer@acme.test')).not.toBe(await blindIndex(other, 'buyer@acme.test'));
  });
});

describe('bearer token digests', () => {
  it('does not store the token itself, and matches on re-derivation', async () => {
    const token = randomBytes(24).toString('base64url');
    const stored = await tokenDigest(keys, token);
    expect(stored).not.toContain(token);
    expect(digestEquals(stored, await tokenDigest(keys, token))).toBe(true);
  });

  it('rejects a different token', async () => {
    const stored = await tokenDigest(keys, 'invite-token-a');
    expect(digestEquals(stored, await tokenDigest(keys, 'invite-token-b'))).toBe(false);
  });

  it('does not collide with a blind index over the same string', async () => {
    // Different derivation labels, so a leaked index cannot be replayed as a token.
    expect(await tokenDigest(keys, 'abc')).not.toBe(await blindIndex(keys, 'abc', 'exact'));
  });

  it('digestEquals is length-safe', () => {
    expect(digestEquals('abc', 'abcd')).toBe(false);
  });
});

describe('password peppering', () => {
  it('produces a fixed-length digest that fits inside bcrypt 72-byte input', async () => {
    const peppered = await pepperPassword(keys, 'correct horse battery staple');
    expect(peppered).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.byteLength(peppered, 'utf8')).toBeLessThanOrEqual(72);
  });

  it('distinguishes passwords that bcrypt alone would truncate to the same value', async () => {
    // bcrypt silently truncates at 72 bytes; peppering hashes first, so these
    // two long passwords stay distinct.
    const a = 'x'.repeat(72) + 'A';
    const b = 'x'.repeat(72) + 'B';
    expect(await pepperPassword(keys, a)).not.toBe(await pepperPassword(keys, b));
  });

  it('is not reproducible without the pepper key, so a stolen hash cannot be cracked offline', async () => {
    const other = new LocalKeyService(randomBytes(32));
    expect(await pepperPassword(keys, 'hunter2')).not.toBe(await pepperPassword(other, 'hunter2'));
  });
});
