import 'dotenv/config';
import { API, operatorSession, register, type Session } from '../securex/e2e-helpers';

/**
 * Know your business end to end, on the running service, through the real
 * routes (kyc/kyb.ts, kyc/registry.ts, kyc/pep/):
 *
 *   details -> refused while incomplete -> company documents, an owner and
 *   director, a PEP, the declaration -> the registry finds the company -> the
 *   PEP screen flags the PEP -> approval needs a note -> approved -> locked ->
 *   erased with every file.
 *
 *   tsx src/kyc/e2e-kyb.ts
 */

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};
async function until<T>(what: string, fn: () => Promise<T>, ok: (v: T) => boolean, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}
async function refusal(fn: () => Promise<unknown>): Promise<string> {
  try { await fn(); return ''; } catch (e) { return String((e as Error).message); }
}

// A 1x1 PNG: a real image, so the upload is accepted; unreadable as a document.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function upload(s: Session, path: string) {
  const fd = new FormData();
  fd.append('file', new Blob([PNG], { type: 'image/png' }), 'scan.png');
  const res = await fetch(`${API}${path}`, { method: 'POST', headers: { cookie: `settlx_session=${s.cookie}` }, body: fd });
  if (!res.ok) throw new Error(`POST ${path} -> ${res.status} ${await res.text()}`);
  return res.json();
}

async function main() {
  const applicant = await register('BUYER');
  const op = await operatorSession();
  console.log('KYB end to end');

  await applicant.call('POST', '/v1/kyc', {
    legalName: 'Camille Martin', countryCode: 'FR', dateOfBirth: '1985-06-01', documentType: 'passport',
    companyName: 'Société Générale', registrationNumber: '552 120 222', companyCountry: 'FR',
  });
  let me = await applicant.call('GET', '/v1/kyc/me');
  check('a new company file lists what it still needs',
    ['registry_extract', 'articles', 'director', 'owners_declaration'].every((m) => me.missing.includes(m)), JSON.stringify(me.missing));

  const sub = (await op.call('GET', '/v1/kyc?status=PENDING')).find((r: any) => r.userId === applicant.userId);
  check('the reviewer sees it', !!sub);
  check('an incomplete file cannot be approved, note or not',
    (await refusal(() => op.call('POST', `/v1/kyc/${sub.id}/decision`, { decision: 'APPROVE', note: 'looks fine' }))).includes('KYB_INCOMPLETE'));

  await upload(applicant, '/v1/kyc/company-document?kind=REGISTRY_EXTRACT');
  await upload(applicant, '/v1/kyc/company-document?kind=ARTICLES');
  check('a company document of an unknown kind is refused',
    (await refusal(() => upload(applicant, '/v1/kyc/company-document?kind=SELFIE'))).includes('400'));

  const { id: ownerId } = await applicant.call('POST', '/v1/kyc/people', {
    isOwner: true, isDirector: true, sharePct: 70, legalName: 'Jean Dupont', dateOfBirth: '1970-02-03', nationality: 'FR', documentType: 'passport',
  });
  const { id: pepId } = await applicant.call('POST', '/v1/kyc/people', {
    isOwner: true, isDirector: false, sharePct: 30, legalName: 'Emmanuel Macron', dateOfBirth: '1977-12-21', nationality: 'FR', documentType: 'national_id',
  });
  check('shares over 100% are pointed out',
    (await applicant.call('POST', '/v1/kyc/people', { id: pepId, isOwner: true, isDirector: false, sharePct: 31, legalName: 'Emmanuel Macron', dateOfBirth: '1977-12-21', nationality: 'FR', documentType: 'national_id' })) &&
    (await applicant.call('GET', '/v1/kyc/me')).missing.includes('shares_over_100'));
  await applicant.call('POST', '/v1/kyc/people', { id: pepId, isOwner: true, isDirector: false, sharePct: 30, legalName: 'Emmanuel Macron', dateOfBirth: '1977-12-21', nationality: 'FR', documentType: 'national_id' });

  await upload(applicant, `/v1/kyc/people/${ownerId}/document`);
  await upload(applicant, `/v1/kyc/people/${pepId}/document`);
  me = await applicant.call('GET', '/v1/kyc/me');
  check('an ID card needs its back too', me.missing.includes('person_document'), JSON.stringify(me.missing));
  await upload(applicant, `/v1/kyc/people/${pepId}/document?side=back`);
  await applicant.call('POST', '/v1/kyc/owners-declaration', { declared: true });
  me = await applicant.call('GET', '/v1/kyc/me');
  check('the file is complete', me.missing.length === 0, JSON.stringify(me.missing));
  check('the applicant sees no screening and no registry result', me.sanctionsCheck === undefined && me.registryCheck === undefined);

  const row = await until('the registry and the screens',
    async () => (await op.call('GET', '/v1/kyc?status=PENDING')).find((r: any) => r.id === sub.id),
    (r: any) => r?.registryCheck?.state === 'done' && !!r?.sanctionsCheck?.pep);
  check('a free registry found the company, under its official name, active', row.registryCheck.found && row.registryCheck.name === 'match'
    && row.registryCheck.status === 'active', JSON.stringify(row.registryCheck));
  const pepReady = (await op.call('GET', '/v1/kyc/pep')).ready;
  if (pepReady) {
    check('the PEP screen flags the politician among the owners',
      row.sanctionsCheck.pep.status === 'review' && row.sanctionsCheck.pep.hits.some((h: any) => !h.discounted && /MACRON/i.test(h.listedName)),
      JSON.stringify(row.sanctionsCheck.pep).slice(0, 400));
    check('approving past a PEP without a note is refused',
      (await refusal(() => op.call('POST', `/v1/kyc/${sub.id}/decision`, { decision: 'APPROVE' }))).match(/PEP_UNRESOLVED|SANCTIONS_UNRESOLVED/) !== null);
  } else {
    console.log('  --   PEP collection not loaded yet: PEP checks skipped');
  }
  check('the reviewer gets each person with their document check, never a document number',
    row.people.length === 2 && row.people.every((p: any) => p.documentNumber === undefined && 'documentCheck' in p));

  const decided = await op.call('POST', `/v1/kyc/${sub.id}/decision`, { decision: 'APPROVE', note: 'e2e: PEP is the test name; registry confirmed' });
  check('approved with a note', decided.status === 'APPROVED');
  check('an approved file is locked',
    (await refusal(() => applicant.call('POST', '/v1/kyc/owners-declaration', { declared: false }))).includes('ALREADY_VERIFIED'));

  const erased = await op.call('POST', `/v1/kyc/${sub.id}/erase`, { reason: 'e2e test data' });
  check('erased, with its files', erased.status === 'ERASED' && erased.fileDeleted === true);
  const after = (await op.call('GET', '/v1/kyc')).find((r: any) => r.id === sub.id);
  check('nothing of the company or its people is left', after && after.people.length === 0 && after.companyDocuments.length === 0 && !after.companyName);

  console.log(failures ? `\nFAIL: ${failures}` : '\nPASS');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
