import { kybMissing, parsePerson, type KybState } from './kyb';
import { subjectsOf } from './sanctions/applicant';

const TODAY = new Date('2026-10-28T00:00:00Z');
const owner = { isOwner: true, isDirector: false, sharePct: 60, legalName: 'Awa Diop', dateOfBirth: '1980-04-12', nationality: 'sn', documentType: 'passport' };

describe('an owner or director', () => {
  it('is an owner, a director or both, with a share for an owner only', () => {
    expect(parsePerson(owner, TODAY)).toMatchObject({ isOwner: true, sharePct: 60, nationality: 'SN', documentNumber: null });
    expect(parsePerson({ ...owner, isOwner: false, isDirector: true, sharePct: 99 }, TODAY)).toMatchObject({ sharePct: null });
    expect(parsePerson({ ...owner, isOwner: false }, TODAY)).toMatch(/owner, a director, or both/);
  });

  it('refuses a share outside (0, 100], a date that is not a real past date, and a bad nationality', () => {
    expect(parsePerson({ ...owner, sharePct: 0 }, TODAY)).toMatch(/share/);
    expect(parsePerson({ ...owner, sharePct: 101 }, TODAY)).toMatch(/share/);
    expect(parsePerson({ ...owner, dateOfBirth: '2030-01-01' }, TODAY)).toMatch(/date of birth/);
    expect(parsePerson({ ...owner, dateOfBirth: '12/04/1980' }, TODAY)).toMatch(/date of birth/);
    expect(parsePerson({ ...owner, nationality: 'Senegal' }, TODAY)).toMatch(/nationality/);
  });
});

describe('what a company file still needs', () => {
  const complete: KybState = {
    companyName: 'Dakar Cashew SARL', registrationNumber: 'SN-DKR-2019-B-1234', companyCountry: 'SN',
    ownersDeclaredAt: '2026-10-28T09:00:00Z',
    documents: [{ kind: 'REGISTRY_EXTRACT' }, { kind: 'ARTICLES' }],
    people: [
      { isOwner: true, isDirector: true, sharePct: '60.00', documentType: 'passport', documentRef: 'r1', documentBackRef: null },
      { isOwner: true, isDirector: false, sharePct: '40.00', documentType: 'national_id', documentRef: 'r2', documentBackRef: 'r3' },
    ],
  };

  it('nothing, when it is complete', () => {
    expect(kybMissing(complete)).toEqual([]);
  });

  it('each gap, named', () => {
    expect(kybMissing({ ...complete, companyCountry: null, documents: [], ownersDeclaredAt: null, people: [] }))
      .toEqual(['company_details', 'registry_extract', 'articles', 'director', 'owners_declaration']);
    expect(kybMissing({ ...complete, people: [{ ...complete.people[0] }, { ...complete.people[1], documentBackRef: null }] }))
      .toEqual(['person_document']);
    expect(kybMissing({ ...complete, people: [complete.people[0], { ...complete.people[1], sharePct: '41' }] }))
      .toEqual(['shares_over_100']);
  });
});

describe('who is screened', () => {
  it('the applicant, the company, and every owner and director', () => {
    const s = subjectsOf({
      legalName: 'Moussa Ba', companyName: 'Dakar Cashew SARL', dateOfBirth: '1975-01-01', countryCode: 'SN',
      people: [{ legalName: 'Awa Diop', dateOfBirth: '1980-04-12', nationality: 'SN' }],
    });
    expect(s).toEqual([
      { kind: 'person', name: 'Moussa Ba', birthYear: 1975, nationality: 'SN' },
      { kind: 'entity', name: 'Dakar Cashew SARL' },
      { kind: 'person', name: 'Awa Diop', birthYear: 1980, nationality: 'SN' },
    ]);
  });
});
