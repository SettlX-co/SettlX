import type { KeyService } from '../crypto/key-service';
import { openIdDocument, sniffIdDocument } from '../kyc-document';
import { compare, toFindings, verdictOf, type MrzComparison, type MrzFindings, type Verdict } from './mrz-check';
import type { MrzReading } from './ocr';

/**
 * Runs the server's check of an applicant's identity document and records it
 * for the reviewer.
 *
 * Called after every upload and every resubmission of details, in the
 * background: OCR takes seconds and the applicant should not wait on it. The
 * reviewer sees "checking" until it lands.
 *
 * The result never decides anything. It is the first thing the reviewer
 * reads, so a passport whose number fails its check digit, or a birth date
 * that disagrees with the one typed, is pointed out instead of having to be
 * spotted. Approval stays a person's decision.
 */

export type DocumentCheck =
  | { state: 'running'; startedAt: string }
  | { state: 'error'; at: string; reason: 'unreadable_file' | 'failed' }
  | {
      state: 'done';
      checkedAt: string;
      verdict: Verdict;
      mrz: MrzFindings | null;
      comparison: MrzComparison | null;
      /** Which side the MRZ was read from. */
      side: 'front' | 'back' | null;
    };

export interface KycRowForCheck {
  id: string;
  userId: string;
  documentType: string | null;
  legalName: string | null;
  dateOfBirth: string | null;
  documentNumber: string | null;
  countryCode: string | null;
  documentRef: string | null;
  documentSha256: string | null;
  documentBackRef: string | null;
  documentBackSha256: string | null;
}

export interface CheckDeps {
  keys: KeyService;
  loadRow: (id: string) => Promise<KycRowForCheck | null>;
  store: (row: KycRowForCheck, check: DocumentCheck) => Promise<boolean>;
  fetchBlob: (ref: string) => Promise<Buffer>;
  readMrz: (sides: Array<{ side: 'front' | 'back'; data: Buffer; contentType: string }>) => Promise<MrzReading | null>;
  audit: (row: KycRowForCheck, verdict: Verdict | 'error') => Promise<void>;
  now: () => Date;
  log: { warn: (o: object, msg: string) => void };
}

export async function runDocumentCheck(deps: CheckDeps, submissionId: string): Promise<DocumentCheck | null> {
  const row = await deps.loadRow(submissionId);
  if (!row || (!row.documentRef && !row.documentBackRef)) return null;

  await deps.store(row, { state: 'running', startedAt: deps.now().toISOString() });

  let sides: Array<{ side: 'front' | 'back'; data: Buffer; contentType: string }>;
  try {
    const opened: typeof sides = [];
    for (const [side, ref, sha] of [
      ['front', row.documentRef, row.documentSha256],
      ['back', row.documentBackRef, row.documentBackSha256],
    ] as const) {
      if (!ref) continue;
      const data = await openIdDocument(deps.keys, row.userId, ref, sha, deps.fetchBlob);
      const kind = sniffIdDocument(data);
      if (kind) opened.push({ side, data, contentType: kind.contentType });
    }
    // An ID card's MRZ is on its back; a passport's is on the page that was
    // uploaded as the front. Trying the likelier side first saves passes.
    sides = row.documentType === 'national_id' ? opened.reverse() : opened;
  } catch (e) {
    deps.log.warn({ err: e, submissionId }, 'KYC document check could not open the document');
    const check: DocumentCheck = { state: 'error', at: deps.now().toISOString(), reason: 'unreadable_file' };
    await deps.store(row, check);
    await deps.audit(row, 'error');
    return check;
  }

  try {
    const reading = await deps.readMrz(sides);
    const mrz = reading ? toFindings(reading.result) : null;
    const comparison = mrz ? compare(mrz, row, deps.now()) : null;
    const check: DocumentCheck = {
      state: 'done',
      checkedAt: deps.now().toISOString(),
      verdict: verdictOf(mrz, comparison),
      mrz,
      comparison,
      side: reading?.side ?? null,
    };
    if (await deps.store(row, check)) await deps.audit(row, check.verdict);
    return check;
  } catch (e) {
    deps.log.warn({ err: e, submissionId }, 'KYC document check failed');
    const check: DocumentCheck = { state: 'error', at: deps.now().toISOString(), reason: 'failed' };
    await deps.store(row, check);
    await deps.audit(row, 'error');
    return check;
  }
}
