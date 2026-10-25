import { randomBytes } from 'node:crypto';
import { LocalKeyService } from '../crypto/key-service';
import { sealIdDocument } from '../kyc-document';
import { findMrz } from './mrz-check';
import { runDocumentCheck, type CheckDeps, type DocumentCheck, type KycRowForCheck } from './document-check';
import type { MrzReading } from './ocr';

const keys = new LocalKeyService(randomBytes(32));
const USER = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-10-25T12:00:00Z');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(32)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(32)]);

// The ICAO ID-card specimen (fictional state of Utopia), as OCR would return it.
const TD1 = 'I<UTOD231458907<<<<<<<<<<<<<<<\n7408122F1204159UTO<<<<<<<<<<<6\nERIKSSON<<ANNA<MARIA<<<<<<<<<<';

async function harness(opts: {
  documentType?: string;
  sides?: Array<'front' | 'back'>;
  reading?: (sides: Array<{ side: 'front' | 'back' }>) => MrzReading | null;
  storeAccepts?: boolean;
  blobFails?: boolean;
}) {
  const blobs = new Map<string, Buffer>();
  const row: KycRowForCheck = {
    id: 'sub-1', userId: USER, documentType: opts.documentType ?? 'national_id',
    legalName: 'Anna Maria Eriksson', dateOfBirth: '1974-08-12', documentNumber: 'D23145890', countryCode: 'SE',
    documentRef: null, documentSha256: null, documentBackRef: null, documentBackSha256: null,
  };
  for (const side of opts.sides ?? ['front', 'back']) {
    const sealed = await sealIdDocument(keys, USER, side === 'front' ? PNG : JPEG);
    const ref = `file:${side}`;
    blobs.set(ref, sealed.ciphertext);
    if (side === 'front') { row.documentRef = sealed.reference(ref); row.documentSha256 = sealed.sha256; }
    else { row.documentBackRef = sealed.reference(ref); row.documentBackSha256 = sealed.sha256; }
  }
  const stored: DocumentCheck[] = [];
  const audited: string[] = [];
  const triedOrder: string[][] = [];
  const deps: CheckDeps = {
    keys,
    loadRow: async (id) => (id === row.id ? row : null),
    store: async (_r, c) => { stored.push(c); return opts.storeAccepts ?? true; },
    fetchBlob: async (ref) => {
      if (opts.blobFails) throw new Error('disk gone');
      return blobs.get(ref)!;
    },
    readMrz: async (sides) => {
      triedOrder.push(sides.map((s) => s.side));
      return opts.reading ? opts.reading(sides) : null;
    },
    audit: async (_r, v) => { audited.push(v); },
    now: () => NOW,
    log: { warn: () => undefined },
  };
  return { deps, row, stored, audited, triedOrder };
}

const specimenReading = (side: 'front' | 'back' = 'back'): MrzReading => {
  const f = findMrz(TD1)!;
  return { result: f.result, lines: f.lines, side, passes: 1 };
};

describe('running the document check', () => {
  it('marks the check running, then records what the MRZ says against the typed details', async () => {
    const h = await harness({ reading: () => specimenReading() });
    const result = await runDocumentCheck(h.deps, 'sub-1');

    expect(h.stored[0].state).toBe('running');
    expect(result).toMatchObject({ state: 'done', side: 'back' });
    const done = result as Extract<DocumentCheck, { state: 'done' }>;
    expect(done.comparison).toMatchObject({
      name: 'match', dateOfBirth: 'match', documentNumber: 'match', documentType: 'match',
      // Utopia is not a real country, and the specimen expired in 2012.
      country: 'not_on_document', expiry: 'expired',
    });
    expect(done.verdict).toBe('needs_attention');
    expect(h.audited).toEqual(['needs_attention']);
  });

  it('reads the back of an ID card first, where its MRZ is', async () => {
    const h = await harness({ documentType: 'national_id', reading: () => specimenReading() });
    await runDocumentCheck(h.deps, 'sub-1');
    expect(h.triedOrder[0]).toEqual(['back', 'front']);
  });

  it('reads the front of a passport first', async () => {
    const h = await harness({ documentType: 'passport', reading: () => specimenReading('front') });
    await runDocumentCheck(h.deps, 'sub-1');
    expect(h.triedOrder[0]).toEqual(['front', 'back']);
  });

  it('says unreadable when no MRZ is found, rather than failing', async () => {
    const h = await harness({ reading: () => null });
    const result = await runDocumentCheck(h.deps, 'sub-1');
    expect(result).toMatchObject({ state: 'done', verdict: 'unreadable', mrz: null, comparison: null });
  });

  // A newer upload landed while OCR ran; its own check will be recorded.
  it('does not audit a check the store refused as stale', async () => {
    const h = await harness({ reading: () => specimenReading(), storeAccepts: false });
    await runDocumentCheck(h.deps, 'sub-1');
    expect(h.audited).toEqual([]);
  });

  it('records an error when the stored document cannot be opened', async () => {
    const h = await harness({ blobFails: true });
    const result = await runDocumentCheck(h.deps, 'sub-1');
    expect(result).toMatchObject({ state: 'error', reason: 'unreadable_file' });
    expect(h.audited).toEqual(['error']);
  });

  it('does nothing when no document is on file', async () => {
    const h = await harness({ sides: [] });
    expect(await runDocumentCheck(h.deps, 'sub-1')).toBeNull();
    expect(h.stored).toEqual([]);
  });
});
