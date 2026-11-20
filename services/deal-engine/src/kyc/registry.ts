import { nameSimilarity, tokens } from './sanctions/names';

/**
 * Looks a company up in a free official source, for the reviewer.
 *
 *   - its LEI, when given, at GLEIF (worldwide);
 *   - a French SIREN or SIRET in the national register (recherche-entreprises.api.gouv.fr);
 *   - a UK company number at Companies House, when an API key is configured;
 *   - otherwise GLEIF again, by registration number and country -- which finds
 *     any company, anywhere, that holds an LEI.
 *
 * What it finds is compared with what the applicant typed: the name, the
 * number, and whether the company is still active. Like the document check,
 * it points the reviewer at what to look at and decides nothing; when no free
 * source knows the company, the reviewer reads the registry extract the
 * applicant uploaded.
 */

export type RegistrySource = 'GLEIF' | 'SIRENE' | 'COMPANIES_HOUSE';
export type Agreement = 'match' | 'partial' | 'mismatch';

export type RegistryCheck =
  | { state: 'running'; startedAt: string }
  | {
      state: 'done';
      checkedAt: string;
      /** The source that answered, or that was asked last when none knew the company. */
      source: RegistrySource | null;
      found: boolean;
      reason?: 'not_found' | 'lookup_failed' | 'no_identifier';
      officialName?: string | null;
      status?: 'active' | 'inactive' | 'unknown';
      registrationNumber?: string | null;
      lei?: string | null;
      incorporatedOn?: string | null;
      address?: string | null;
      name?: Agreement;
      number?: 'match' | 'mismatch' | 'unknown';
    };

export interface CompanyForLookup {
  companyName: string | null;
  registrationNumber: string | null;
  companyCountry: string | null;
  lei: string | null;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RegistryDeps {
  fetch: Fetch;
  companiesHouseKey?: string | null;
  now: () => Date;
}

/** The parts of a registry record a reviewer compares. */
export interface Found {
  source: RegistrySource;
  officialName: string | null;
  status: 'active' | 'inactive' | 'unknown';
  registrationNumber: string | null;
  lei: string | null;
  incorporatedOn: string | null;
  address: string | null;
}

export const normalNumber = (n: string | null | undefined) => (n ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const joined = (parts: Array<string | null | undefined>) => parts.map((p) => (p ?? '').trim()).filter(Boolean).join(', ') || null;
const day = (d: string | null | undefined) => (d ? String(d).slice(0, 10) : null);

/** One GLEIF `lei-records` item. */
export function fromGleif(rec: any): Found {
  const e = rec?.attributes?.entity ?? {};
  const a = e.legalAddress ?? {};
  return {
    source: 'GLEIF',
    officialName: e.legalName?.name ?? null,
    status: e.status === 'ACTIVE' ? 'active' : e.status === 'INACTIVE' ? 'inactive' : 'unknown',
    registrationNumber: e.registeredAs ?? null,
    lei: rec?.id ?? rec?.attributes?.lei ?? null,
    incorporatedOn: day(e.creationDate),
    address: joined([...(a.addressLines ?? []), a.postalCode, a.city, a.country]),
  };
}

/** One result of recherche-entreprises.api.gouv.fr. */
export function fromSirene(r: any): Found {
  return {
    source: 'SIRENE',
    officialName: r?.nom_raison_sociale ?? r?.nom_complet ?? null,
    status: r?.etat_administratif === 'A' ? 'active' : r?.etat_administratif === 'C' ? 'inactive' : 'unknown',
    registrationNumber: r?.siren ?? null,
    lei: null,
    incorporatedOn: day(r?.date_creation),
    address: r?.siege?.adresse ?? null,
  };
}

/** Companies House `GET /company/{number}`. */
export function fromCompaniesHouse(c: any): Found {
  const a = c?.registered_office_address ?? {};
  return {
    source: 'COMPANIES_HOUSE',
    officialName: c?.company_name ?? null,
    status: c?.company_status === 'active' ? 'active' : c?.company_status ? 'inactive' : 'unknown',
    registrationNumber: c?.company_number ?? null,
    lei: null,
    incorporatedOn: day(c?.date_of_creation),
    address: joined([a.address_line_1, a.address_line_2, a.postal_code, a.locality, a.country]),
  };
}

export function nameAgreement(typed: string | null, official: string | null): Agreement {
  const s = nameSimilarity(tokens(typed ?? '', 'entity'), tokens(official ?? '', 'entity'), 'entity');
  return s >= 0.9 ? 'match' : s >= 0.7 ? 'partial' : 'mismatch';
}

/** The comparison a reviewer reads, from what was found and what was typed. */
export function compareFound(c: CompanyForLookup, f: Found, at: Date): RegistryCheck {
  const typed = normalNumber(c.registrationNumber);
  const official = normalNumber(f.registrationNumber);
  return {
    state: 'done', checkedAt: at.toISOString(), source: f.source, found: true,
    officialName: f.officialName, status: f.status, registrationNumber: f.registrationNumber, lei: f.lei,
    incorporatedOn: f.incorporatedOn, address: f.address,
    name: nameAgreement(c.companyName, f.officialName),
    // A SIRET is the SIREN plus five digits: the company is the first nine.
    number: !typed || !official ? 'unknown'
      : typed === official || (f.source === 'SIRENE' && typed.slice(0, 9) === official) ? 'match' : 'mismatch',
  };
}

const TIMEOUT_MS = 10_000;

async function getJson(deps: RegistryDeps, url: string, init: RequestInit = {}): Promise<any | null> {
  const res = await deps.fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json', ...(init.headers ?? {}) } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function gleifByLei(deps: RegistryDeps, lei: string): Promise<Found | null> {
  const j = await getJson(deps, `https://api.gleif.org/api/v1/lei-records/${encodeURIComponent(lei)}`);
  return j?.data ? fromGleif(j.data) : null;
}

async function gleifByNumber(deps: RegistryDeps, number: string, country: string): Promise<Found | null> {
  const q = new URLSearchParams({
    'filter[entity.registeredAs]': number, 'filter[entity.legalAddress.country]': country, 'page[size]': '5',
  });
  const j = await getJson(deps, `https://api.gleif.org/api/v1/lei-records?${q}`);
  const rec = (j?.data ?? []).find((r: any) => normalNumber(r?.attributes?.entity?.registeredAs) === normalNumber(number)) ?? j?.data?.[0];
  return rec ? fromGleif(rec) : null;
}

async function sirene(deps: RegistryDeps, number: string): Promise<Found | null> {
  const siren = normalNumber(number).slice(0, 9);
  if (!/^\d{9}$/.test(siren)) return null;
  const j = await getJson(deps, `https://recherche-entreprises.api.gouv.fr/search?q=${siren}&per_page=1`);
  const r = (j?.results ?? []).find((x: any) => x?.siren === siren);
  return r ? fromSirene(r) : null;
}

async function companiesHouse(deps: RegistryDeps, number: string): Promise<Found | null> {
  const auth = Buffer.from(`${deps.companiesHouseKey}:`).toString('base64');
  const j = await getJson(deps, `https://api.company-information.service.gov.uk/company/${encodeURIComponent(normalNumber(number))}`,
    { headers: { Authorization: `Basic ${auth}` } });
  return j ? fromCompaniesHouse(j) : null;
}

export async function lookupCompany(c: CompanyForLookup, deps: RegistryDeps): Promise<RegistryCheck> {
  const at = () => deps.now().toISOString();
  const lei = normalNumber(c.lei);
  const number = (c.registrationNumber ?? '').trim();
  const country = (c.companyCountry ?? '').toUpperCase();
  if (!lei && !(number && country)) return { state: 'done', checkedAt: at(), source: null, found: false, reason: 'no_identifier' };

  const tries: Array<[RegistrySource, () => Promise<Found | null>]> = [];
  if (lei) tries.push(['GLEIF', () => gleifByLei(deps, lei)]);
  if (number && country === 'FR') tries.push(['SIRENE', () => sirene(deps, number)]);
  if (number && country === 'GB' && deps.companiesHouseKey) tries.push(['COMPANIES_HOUSE', () => companiesHouse(deps, number)]);
  if (number && country) tries.push(['GLEIF', () => gleifByNumber(deps, number, country)]);

  let last: RegistrySource | null = null;
  let failed = false;
  for (const [source, run] of tries) {
    last = source;
    try {
      const f = await run();
      if (f) return compareFound(c, f, deps.now());
    } catch {
      failed = true; // the next source may still answer
    }
  }
  return { state: 'done', checkedAt: at(), source: last, found: false, reason: failed ? 'lookup_failed' : 'not_found' };
}
