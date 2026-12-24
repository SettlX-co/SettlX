import { createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { DealErasedError, LocalKeyService, setDealSecrets } from './crypto/key-service';
import { openDealDocument, sealDealDocument } from './doc-crypto';
import { sealedUnderPlatformKey } from './doc-crypto.fixture';

const keys = new LocalKeyService(randomBytes(32));
const DEAL = randomUUID();
const OTHER_DEAL = randomUUID();
const TEXT = Buffer.from('BILL OF LADING no. 118, 20 t raw cashew nuts');

let secrets: Record<string, Buffer | 'erased'>;
const savedKey = process.env.DOC_ENCRYPTION_KEY;
beforeEach(() => {
  secrets = { [DEAL]: randomBytes(32), [OTHER_DEAL]: randomBytes(32) };
  setDealSecrets({ secretFor: async (id) => secrets[id] ?? null });
  process.env.DOC_ENCRYPTION_KEY = randomBytes(32).toString('base64');
});
afterAll(() => {
  setDealSecrets(null);
  if (savedKey === undefined) delete process.env.DOC_ENCRYPTION_KEY; else process.env.DOC_ENCRYPTION_KEY = savedKey;
});

/** The row and the stored file of a document, as the routes keep them. */
async function stored(dealId = DEAL, plaintext = TEXT) {
  const id = randomUUID();
  const { ciphertext, ...sealed } = await sealDealDocument(keys, { id, dealId }, plaintext);
  return { ciphertext, row: { id, dealId, ...sealed } };
}

describe("a deal document's own key", () => {
  it('opens the document, whose fingerprint is that of the plaintext', async () => {
    const { ciphertext, row } = await stored();
    expect(ciphertext.includes(Buffer.from('cashew'))).toBe(false);
    expect(row.sha256).toBe(createHash('sha256').update(TEXT).digest('hex'));
    expect(await openDealDocument(keys, row, ciphertext)).toEqual(TEXT);
  });

  it('opens an empty file', async () => {
    const { ciphertext, row } = await stored(DEAL, Buffer.alloc(0));
    expect(await openDealDocument(keys, row, ciphertext)).toEqual(Buffer.alloc(0));
  });

  it('needs no platform document key', async () => {
    delete process.env.DOC_ENCRYPTION_KEY;
    const { ciphertext, row } = await stored();
    expect(await openDealDocument(keys, row, ciphertext)).toEqual(TEXT);
  });

  it("is random and wrapped: neither the deal's key nor another document's key opens the file", async () => {
    const [a, b] = [await stored(), await stored()];
    const dealKey = await keys.dataKey({ kind: 'deal', id: DEAL });
    const raw = createDecipheriv('aes-256-gcm', dealKey, Buffer.from(a.row.iv, 'base64'));
    expect(raw.update(a.ciphertext)).not.toEqual(TEXT);
    await expect(openDealDocument(keys, { ...a.row, wrappedKey: b.row.wrappedKey }, a.ciphertext)).rejects.toThrow();
  });
});

describe('a document tied to its deal', () => {
  it('does not open on another deal, nor as another document of the same deal', async () => {
    const { ciphertext, row } = await stored();
    await expect(openDealDocument(keys, { ...row, dealId: OTHER_DEAL }, ciphertext)).rejects.toThrow();
    await expect(openDealDocument(keys, { ...row, id: randomUUID() }, ciphertext)).rejects.toThrow();
  });

  // One key for every scope, so only the associated data can refuse the move.
  it('is refused by the associated data even where the deals shared one key', async () => {
    const one = randomBytes(32);
    const flat = { ...keys, dataKey: async () => one } as unknown as LocalKeyService;
    const id = randomUUID();
    const { ciphertext, ...sealed } = await sealDealDocument(flat, { id, dealId: DEAL }, TEXT);
    expect(await openDealDocument(flat, { id, dealId: DEAL, ...sealed }, ciphertext)).toEqual(TEXT);
    await expect(openDealDocument(flat, { id, dealId: OTHER_DEAL, ...sealed }, ciphertext)).rejects.toThrow();
    await expect(openDealDocument(flat, { id: randomUUID(), dealId: DEAL, ...sealed }, ciphertext)).rejects.toThrow();
  });

  it('does not open once altered', async () => {
    const { ciphertext, row } = await stored();
    ciphertext[0] ^= 1;
    await expect(openDealDocument(keys, row, ciphertext)).rejects.toThrow();
  });
});

describe('an erased deal', () => {
  it('leaves its documents unreadable, though the file and its row survive', async () => {
    const { ciphertext, row } = await stored();
    secrets[DEAL] = 'erased';
    await expect(openDealDocument(keys, row, ciphertext)).rejects.toBeInstanceOf(DealErasedError);
    // Nor does the root key without the secret: what a backup of the files and rows would leave.
    delete secrets[DEAL];
    await expect(openDealDocument(keys, row, ciphertext)).rejects.toThrow();
  });

  it('takes no new document', async () => {
    secrets[DEAL] = 'erased';
    await expect(stored()).rejects.toBeInstanceOf(DealErasedError);
  });
});

describe('the version marker on the row', () => {
  it('reads a file stored under the platform key when there is no wrapped key', async () => {
    const { ciphertext, ...old } = sealedUnderPlatformKey(TEXT);
    expect(await openDealDocument(keys, { id: randomUUID(), dealId: DEAL, ...old, wrappedKey: null }, ciphertext)).toEqual(TEXT);
  });

  it('never falls back to the platform key: a marker taken off, or unknown, is refused', async () => {
    const { ciphertext, row } = await stored();
    await expect(openDealDocument(keys, { ...row, wrappedKey: null }, ciphertext)).rejects.toThrow();
    await expect(openDealDocument(keys, { ...row, wrappedKey: row.wrappedKey.replace(/^d1\./, 'd9.') }, ciphertext)).rejects.toThrow(/unknown/);
    await expect(openDealDocument(keys, { ...row, wrappedKey: 'd1.AAAA' }, ciphertext)).rejects.toThrow(/malformed/);
  });
});
