import { compareFound, fromCompaniesHouse, fromGleif, fromSirene, lookupCompany } from './registry';

const NOW = new Date('2026-10-28T10:00:00Z');

const gleifRecord = {
  id: 'O2RNE8IBXP4R0TD8PU41',
  attributes: {
    entity: {
      legalName: { name: 'SOCIETE GENERALE' }, status: 'ACTIVE', registeredAs: '552120222',
      creationDate: '1864-05-04T00:00:00Z',
      legalAddress: { addressLines: ['29 BOULEVARD HAUSSMANN'], postalCode: '75009', city: 'PARIS', country: 'FR' },
    },
  },
};
const sireneResult = {
  siren: '552120222', nom_complet: 'SOCIETE GENERALE (SG)', nom_raison_sociale: 'SOCIETE GENERALE',
  etat_administratif: 'A', date_creation: '1900-01-01', siege: { adresse: '29 BOULEVARD HAUSSMANN 75009 PARIS' },
};

describe('reading each registry', () => {
  it('GLEIF, the French register and Companies House each give name, status, number and address', () => {
    expect(fromGleif(gleifRecord)).toMatchObject({
      source: 'GLEIF', officialName: 'SOCIETE GENERALE', status: 'active', registrationNumber: '552120222',
      lei: 'O2RNE8IBXP4R0TD8PU41', incorporatedOn: '1864-05-04', address: '29 BOULEVARD HAUSSMANN, 75009, PARIS, FR',
    });
    expect(fromSirene({ ...sireneResult, etat_administratif: 'C' })).toMatchObject({ source: 'SIRENE', officialName: 'SOCIETE GENERALE', status: 'inactive' });
    expect(fromCompaniesHouse({
      company_name: 'ACME TRADING LTD', company_number: '01234567', company_status: 'active', date_of_creation: '2001-02-03',
      registered_office_address: { address_line_1: '1 High St', locality: 'London', postal_code: 'E1 1AA' },
    })).toMatchObject({ source: 'COMPANIES_HOUSE', status: 'active', registrationNumber: '01234567', address: '1 High St, E1 1AA, London' });
  });
});

describe('comparing with what was typed', () => {
  const typed = { companyName: 'Société Générale', registrationNumber: '552 120 222 00013', companyCountry: 'FR', lei: null };
  it('a SIRET matches its company\'s SIREN, and accents and spacing do not matter', () => {
    expect(compareFound(typed, fromSirene(sireneResult), NOW)).toMatchObject({ found: true, name: 'match', number: 'match', status: 'active' });
  });
  it('a different name and number are pointed out', () => {
    expect(compareFound({ ...typed, companyName: 'Banque Populaire', registrationNumber: '123456789' }, fromGleif(gleifRecord), NOW))
      .toMatchObject({ name: 'mismatch', number: 'mismatch' });
  });
});

describe('which source is asked', () => {
  const answering = (routes: Record<string, unknown>) => {
    const asked: string[] = [];
    const fetch = async (url: string) => {
      asked.push(url);
      const hit = Object.entries(routes).find(([k]) => url.includes(k));
      if (!hit) return new Response('{}', { status: 404 });
      if (hit[1] === 'fail') return new Response('down', { status: 503 });
      return new Response(JSON.stringify(hit[1]), { status: 200 });
    };
    return { asked, deps: { fetch, now: () => NOW } };
  };

  it('an LEI goes to GLEIF first', async () => {
    const { asked, deps } = answering({ 'lei-records/O2RNE8IBXP4R0TD8PU41': { data: gleifRecord } });
    const r = await lookupCompany({ companyName: 'Societe Generale', registrationNumber: '552120222', companyCountry: 'FR', lei: 'O2RNE8IBXP4R0TD8PU41' }, deps);
    expect(r).toMatchObject({ found: true, source: 'GLEIF', name: 'match' });
    expect(asked).toHaveLength(1);
  });

  it('a French company goes to the national register, and to GLEIF when the register is down', async () => {
    const ok = answering({ 'recherche-entreprises': { results: [sireneResult] } });
    expect(await lookupCompany({ companyName: 'Societe Generale', registrationNumber: '552120222', companyCountry: 'FR', lei: null }, ok.deps))
      .toMatchObject({ found: true, source: 'SIRENE' });
    const down = answering({ 'recherche-entreprises': 'fail', 'lei-records?': { data: [gleifRecord] } });
    expect(await lookupCompany({ companyName: 'Societe Generale', registrationNumber: '552120222', companyCountry: 'FR', lei: null }, down.deps))
      .toMatchObject({ found: true, source: 'GLEIF' });
  });

  it('a company no free source knows is not found; one that cannot be asked is a failed lookup', async () => {
    const none = answering({ 'lei-records?': { data: [] } });
    expect(await lookupCompany({ companyName: 'Dakar Cashew SARL', registrationNumber: 'SN-DKR-2019-B-1234', companyCountry: 'SN', lei: null }, none.deps))
      .toMatchObject({ found: false, reason: 'not_found', source: 'GLEIF' });
    const down = answering({ 'lei-records?': 'fail' });
    expect(await lookupCompany({ companyName: 'X', registrationNumber: '1', companyCountry: 'SN', lei: null }, down.deps))
      .toMatchObject({ found: false, reason: 'lookup_failed' });
    expect(await lookupCompany({ companyName: 'X', registrationNumber: null, companyCountry: null, lei: null }, none.deps))
      .toMatchObject({ found: false, reason: 'no_identifier' });
  });
});
