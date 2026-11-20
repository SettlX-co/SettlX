/**
 * Know your business: what a company's application must hold before a
 * reviewer can approve it, on top of the applicant's own identity check.
 *
 *   - the company: name, registration number, country (and its LEI if it has one);
 *   - its registry extract and articles (the ownership register is optional);
 *   - its beneficial owners -- everyone holding 25% or more -- and its
 *     directors, each with an identity document, read and checked like the
 *     applicant's own (no selfie: they are not the ones at the screen);
 *   - the applicant's declaration that the owners listed are all of them.
 *
 * Everyone named is screened against the sanctions lists and the PEP
 * collection with the applicant and the company.
 */

export const COMPANY_DOCUMENT_KINDS = ['REGISTRY_EXTRACT', 'ARTICLES', 'OWNERSHIP'] as const;
export type CompanyDocumentKind = (typeof COMPANY_DOCUMENT_KINDS)[number];
export const REQUIRED_COMPANY_DOCUMENTS: readonly CompanyDocumentKind[] = ['REGISTRY_EXTRACT', 'ARTICLES'];

/** A beneficial owner holds this share or more, directly or indirectly. */
export const OWNER_THRESHOLD_PCT = 25;
export const MAX_PEOPLE = 20;

export interface KybPersonInput {
  isOwner: boolean;
  isDirector: boolean;
  /** Owners only; null for a director who holds nothing. */
  sharePct: number | null;
  legalName: string;
  dateOfBirth: string;
  /** ISO alpha-2. */
  nationality: string;
  documentType: 'passport' | 'national_id';
  documentNumber: string | null;
}

/** A person's details from a request body, or why they are refused. */
export function parsePerson(b: any, today = new Date()): KybPersonInput | string {
  const isOwner = b?.isOwner === true;
  const isDirector = b?.isDirector === true;
  if (!isOwner && !isDirector) return 'a person must be an owner, a director, or both';
  const legalName = String(b?.legalName ?? '').trim().slice(0, 200);
  if (legalName.length < 2) return 'the full legal name is required';
  const dateOfBirth = String(b?.dateOfBirth ?? '').trim();
  const dob = /^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) ? new Date(`${dateOfBirth}T00:00:00Z`) : null;
  if (!dob || Number.isNaN(dob.getTime()) || dob > today || dob.getUTCFullYear() < 1900) return 'the date of birth must be a real date, YYYY-MM-DD';
  const nationality = String(b?.nationality ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(nationality)) return 'nationality must be an ISO-3166 alpha-2 code';
  const documentType = b?.documentType;
  if (documentType !== 'passport' && documentType !== 'national_id') return 'documentType must be passport or national_id';
  let sharePct: number | null = null;
  if (isOwner) {
    sharePct = Number(b?.sharePct);
    if (!Number.isFinite(sharePct) || sharePct <= 0 || sharePct > 100) return 'an owner\'s share must be more than 0 and at most 100 percent';
    sharePct = Math.round(sharePct * 100) / 100;
  }
  const documentNumber = b?.documentNumber ? String(b.documentNumber).trim().slice(0, 100) || null : null;
  return { isOwner, isDirector, sharePct, legalName, dateOfBirth, nationality, documentType, documentNumber };
}

export type KybMissing =
  | 'company_details'
  | 'registry_extract'
  | 'articles'
  | 'director'
  | 'owners_declaration'
  | 'person_document'
  | 'shares_over_100';

export interface KybState {
  companyName: string | null;
  registrationNumber: string | null;
  companyCountry: string | null;
  ownersDeclaredAt: Date | string | null;
  documents: Array<{ kind: string }>;
  people: Array<{ isOwner: boolean; isDirector: boolean; sharePct: number | string | null; documentType: string | null; documentRef: string | null; documentBackRef: string | null }>;
}

/** What is still missing from a company's application; empty when it can be decided. */
export function kybMissing(s: KybState): KybMissing[] {
  const out: KybMissing[] = [];
  if (!s.companyName?.trim() || !s.registrationNumber?.trim() || !/^[A-Z]{2}$/.test(s.companyCountry ?? '')) out.push('company_details');
  const kinds = new Set(s.documents.map((d) => d.kind));
  if (!kinds.has('REGISTRY_EXTRACT')) out.push('registry_extract');
  if (!kinds.has('ARTICLES')) out.push('articles');
  if (!s.people.some((p) => p.isDirector)) out.push('director');
  if (!s.ownersDeclaredAt) out.push('owners_declaration');
  if (s.people.some((p) => !p.documentRef || (p.documentType === 'national_id' && !p.documentBackRef))) out.push('person_document');
  const shares = s.people.filter((p) => p.isOwner).reduce((t, p) => t + Number(p.sharePct ?? 0), 0);
  if (shares > 100.0001) out.push('shares_over_100');
  return out;
}
