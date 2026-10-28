import { tokens } from './names';
import { STALE_AFTER_MS, type SanctionsLists } from './lists';
import type { Hit, Subject } from './screen';
import type { SourceId } from './sources';

/**
 * Screens one KYC application against the lists and says what a reviewer
 * must do about it.
 *
 *   clear        no listed name matches closely enough
 *   review       at least one match not discounted by birth year
 *   unavailable  a list has never loaded, so "no match" would be a guess
 *
 * Who is screened: the person, by the name they typed and by the name read
 * off their document's MRZ when that differs (a typed name can be "Bob" on a
 * passport that says "Robert"), and their company, against listed entities.
 *
 * ## Never shown to the applicant
 *
 * Telling someone they are being looked at as a possible sanctions match is
 * "tipping off", which AML law forbids. The result goes to SettlX reviewers
 * only; the applicant sees their application pending, as for any other.
 */

export interface SanctionsCheck {
  state: 'done';
  screenedAt: string;
  status: 'clear' | 'review' | 'unavailable';
  hits: Hit[];
  lists: Array<{ source: SourceId; fetchedAt: string | null; stale: boolean }>;
  /**
   * The PEP screen (kyc/pep/), beside the sanctions one and never mixed into
   * `status`: a PEP is someone to look at more closely, not a prohibited party,
   * so it needs a reviewer's note to approve but never holds a deal's funding.
   */
  pep?: PepCheck;
}

export interface PepCheck {
  status: 'clear' | 'review' | 'unavailable';
  hits: Hit[];
  fetchedAt: string | null;
  stale: boolean;
}

type DocumentRead = { state: string; mrz?: { firstName: string | null; lastName: string | null } | null } | null;

export interface ApplicantForScreening {
  legalName: string | null;
  companyName: string | null;
  dateOfBirth: string | null;
  countryCode: string | null;
  documentCheck?: DocumentRead;
  /** The company's owners and directors (kyc/kyb.ts). */
  people?: Array<{ legalName: string | null; dateOfBirth: string | null; nationality: string | null; documentCheck?: DocumentRead }>;
}

function birthYear(dob: string | null): number | null {
  const m = (dob ?? '').match(/\b(19|20)\d{2}\b/);
  return m ? Number(m[0]) : null;
}

/** A person by the name typed, and by the name read off their document when it differs. */
function personSubjects(legalName: string | null, dateOfBirth: string | null, nationality: string | null, doc?: DocumentRead): Subject[] {
  const year = birthYear(dateOfBirth);
  const out: Subject[] = [];
  if (legalName?.trim()) out.push({ kind: 'person', name: legalName, birthYear: year, nationality });
  const mrz = doc?.state === 'done' ? doc.mrz : null;
  const mrzName = [mrz?.firstName, mrz?.lastName].filter(Boolean).join(' ');
  if (mrzName) {
    const typed = new Set(tokens(legalName ?? '', 'person'));
    const read = tokens(mrzName, 'person');
    if (read.some((t) => !typed.has(t))) out.push({ kind: 'person', name: mrzName, birthYear: year, nationality });
  }
  return out;
}

export function subjectsOf(a: ApplicantForScreening): Subject[] {
  const out = personSubjects(a.legalName, a.dateOfBirth, a.countryCode ?? null, a.documentCheck);
  if (a.companyName?.trim()) out.push({ kind: 'entity', name: a.companyName });
  for (const p of a.people ?? []) out.push(...personSubjects(p.legalName, p.dateOfBirth, p.nationality, p.documentCheck));
  return out;
}

/** The PEP screen of every person in the application. */
export async function screenPeps(
  store: { ready: boolean; screen: (s: Subject) => Promise<Hit[]>; status: () => { fetchedAt: string | null }; stale: (now?: Date) => boolean },
  a: ApplicantForScreening,
  now = new Date(),
): Promise<PepCheck> {
  const byRef = new Map<string, Hit>();
  for (const s of subjectsOf(a)) {
    if (s.kind !== 'person') continue;
    for (const h of await store.screen(s)) {
      const prev = byRef.get(h.ref);
      if (!prev || (prev.discounted && !h.discounted) || (prev.discounted === h.discounted && h.score > prev.score)) byRef.set(h.ref, h);
    }
  }
  const hits = [...byRef.values()].sort((x, y) => Number(x.discounted) - Number(y.discounted) || y.score - x.score);
  return {
    status: !store.ready ? 'unavailable' : hits.some((h) => !h.discounted) ? 'review' : 'clear',
    hits,
    fetchedAt: store.status().fetchedAt,
    stale: store.stale(now),
  };
}

export function screenApplicant(lists: SanctionsLists, a: ApplicantForScreening, now = new Date()): SanctionsCheck {
  const byRef = new Map<string, Hit>();
  for (const s of subjectsOf(a)) {
    for (const h of lists.screen(s)) {
      const prev = byRef.get(h.ref);
      if (!prev || (prev.discounted && !h.discounted) || (prev.discounted === h.discounted && h.score > prev.score)) {
        byRef.set(h.ref, h);
      }
    }
  }
  const hits = [...byRef.values()].sort((x, y) => Number(x.discounted) - Number(y.discounted) || y.score - x.score);
  return {
    state: 'done',
    screenedAt: now.toISOString(),
    status: !lists.ready ? 'unavailable' : hits.some((h) => !h.discounted) ? 'review' : 'clear',
    hits,
    lists: lists.lists().map((l) => ({
      source: l.source,
      fetchedAt: l.fetchedAt,
      stale: !l.fetchedAt || now.getTime() - Date.parse(l.fetchedAt) > STALE_AFTER_MS,
    })),
  };
}
