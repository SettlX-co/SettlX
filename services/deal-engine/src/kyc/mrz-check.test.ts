import {
  findMrz, toFindings, compare, compareName, verdictOf, typedDateToYymmdd, expiryState,
} from './mrz-check';

/** ICAO 9303 check digit: weights 7-3-1, digits as themselves, A=10..Z=35, '<'=0. */
function cd(s: string): string {
  const w = [7, 3, 1];
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const v = c === '<' ? 0 : /\d/.test(c) ? Number(c) : c.charCodeAt(0) - 55;
    sum += v * w[i % 3];
  }
  return String(sum % 10);
}

const pad = (s: string, n: number) => (s + '<'.repeat(n)).slice(0, n);

/** A TD3 (passport) MRZ with correct check digits. */
function passport(o: {
  state: string; surname: string; given: string; number: string; nationality: string;
  dob: string; sex: 'M' | 'F'; expiry: string;
}): string[] {
  const l1 = pad(`P<${o.state}${o.surname}<<${o.given.replace(/ /g, '<')}`, 44);
  const num = pad(o.number, 9);
  const personal = '<'.repeat(14);
  const body = `${num}${cd(num)}${o.nationality}${o.dob}${cd(o.dob)}${o.sex}${o.expiry}${cd(o.expiry)}${personal}${cd(personal)}`;
  const composite = cd(`${num}${cd(num)}${o.dob}${cd(o.dob)}${o.expiry}${cd(o.expiry)}${personal}${cd(personal)}`);
  return [l1, body + composite];
}

const NOW = new Date('2026-10-25T12:00:00Z');
const AMELIE = {
  state: 'FRA', surname: 'DUPONT', given: 'AMELIE CLAIRE', number: '18AB12345', nationality: 'FRA',
  dob: '850314', sex: 'F' as const, expiry: '320601',
};
const AMELIE_TYPED = {
  legalName: 'Amélie Claire Dupont', dateOfBirth: '1985-03-14', documentNumber: '18AB12345',
  countryCode: 'FR', documentType: 'passport',
};

// The ICAO 9303 specimens: a fictional holder from the fictional state of Utopia.
const ICAO_TD3 = [
  'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<',
  'L898902C36UTO7408122F1204159ZE184226B<<<<<10',
];
const ICAO_TD1 = [
  'I<UTOD231458907<<<<<<<<<<<<<<<',
  '7408122F1204159UTO<<<<<<<<<<<6',
  'ERIKSSON<<ANNA<MARIA<<<<<<<<<<',
];

describe('finding the MRZ in OCR text', () => {
  // Utopia is not a real state, so the specimen is not fully valid -- which is
  // itself the check working. Its check digits are all correct.
  it('reads the ICAO passport specimen, every check digit verified', () => {
    const found = findMrz(ICAO_TD3.join('\n'))!;
    expect(found).not.toBeNull();
    const m = toFindings(found.result);
    expect(m).toMatchObject({
      format: 'TD3', valid: false, checkDigitsValid: true, documentNumber: 'L898902C3', birthDate: '740812',
      expirationDate: '120415', lastName: 'ERIKSSON', firstName: 'ANNA MARIA', nationality: null,
    });
  });

  it('reads the ICAO ID-card specimen', () => {
    const m = toFindings(findMrz(ICAO_TD1.join('\n'))!.result);
    expect(m).toMatchObject({ format: 'TD1', checkDigitsValid: true, documentNumber: 'D23145890' });
  });

  // What OCR actually hands back: the visual zone around it, spaces inside the
  // lines, a letter O where a zero belongs, and trailing filler dropped.
  it('finds it inside a whole page of noisy OCR, and repairs the reading', () => {
    const [l1, l2] = passport(AMELIE);
    const noisy = [
      'REPUBLIQUE FRANCAISE',
      'PASSEPORT  PASSPORT',
      'Nom / Surname  DUPONT',
      l1.replace(/<+$/, '<<<<'),
      l2.slice(0, 20).replace(/ /g, '') + ' ' + l2.slice(20).replace('0', 'O'),
      'Signature du titulaire',
    ].join('\n');
    const found = findMrz(noisy)!;
    expect(found).not.toBeNull();
    const m = toFindings(found.result);
    expect(m.valid).toBe(true);
    expect(m.documentNumber).toBe('18AB12345');
  });

  it('returns nothing for text with no MRZ in it', () => {
    expect(findMrz('CERTIFICATE OF INCORPORATION\nCompany number 01234567\nDated 1 May 2020')).toBeNull();
    expect(verdictOf(null, null)).toBe('unreadable');
  });

  // A document number edited by hand, check digit left alone: the cheapest
  // forgery there is, and the one check digits exist to catch.
  it('flags a document number that does not match its check digit', () => {
    const [l1, l2] = passport(AMELIE);
    const tampered = l2.replace('18AB12345', '18AB12346');
    const found = findMrz([l1, tampered].join('\n'))!;
    const m = toFindings(found.result);
    expect(m.valid).toBe(false);
    expect(verdictOf(m, compare(m, AMELIE_TYPED, NOW))).toBe('needs_attention');
  });
});

describe('comparing the MRZ with what was typed', () => {
  const m = toFindings(findMrz(passport(AMELIE).join('\n'))!.result);

  it('calls a fully matching, unexpired passport consistent', () => {
    const c = compare(m, AMELIE_TYPED, NOW);
    expect(c).toEqual({
      name: 'match', dateOfBirth: 'match', documentNumber: 'match',
      country: 'match', documentType: 'match', expiry: 'valid',
    });
    expect(verdictOf(m, c)).toBe('consistent');
  });

  it('accepts a day-first birth date', () => {
    expect(compare(m, { ...AMELIE_TYPED, dateOfBirth: '14/03/1985' }, NOW).dateOfBirth).toBe('match');
  });

  it('catches each field that disagrees', () => {
    const c = compare(m, {
      legalName: 'Marc Leroy', dateOfBirth: '1985-03-15', documentNumber: '18AB99999',
      countryCode: 'BE', documentType: 'national_id',
    }, NOW);
    expect(c).toMatchObject({
      name: 'mismatch', dateOfBirth: 'mismatch', documentNumber: 'mismatch',
      country: 'mismatch', documentType: 'mismatch',
    });
    expect(verdictOf(m, c)).toBe('needs_attention');
  });

  it('says when the applicant left a field blank, rather than calling it a mismatch', () => {
    const c = compare(m, { legalName: 'Amelie Dupont', countryCode: 'FR', documentType: 'passport' }, NOW);
    expect(c.documentNumber).toBe('not_given');
    expect(c.dateOfBirth).toBe('not_given');
    // Without a birth date to compare there is nothing to call consistent.
    expect(verdictOf(m, c)).toBe('needs_attention');
  });

  it('marks an expired document', () => {
    const old = toFindings(findMrz(passport({ ...AMELIE, expiry: '240101' }).join('\n'))!.result);
    const c = compare(old, AMELIE_TYPED, NOW);
    expect(c.expiry).toBe('expired');
    expect(verdictOf(old, c)).toBe('needs_attention');
  });

  it('reads an ID-card code as a national ID, and has no country for Utopia', () => {
    const id = toFindings(findMrz(ICAO_TD1.join('\n'))!.result);
    const c = compare(id, { legalName: 'Anna Maria Eriksson', countryCode: 'SE', documentType: 'national_id' }, NOW);
    expect(c.documentType).toBe('match');
    expect(c.country).toBe('not_on_document');
    expect(c.name).toBe('match');
  });
});

describe('names', () => {
  // ICAO transliterates Ü to UE; many issuers just drop the accent.
  it('matches both ways of writing an umlaut', () => {
    expect(compareName('Jürgen Müller', 'MUELLER', 'JUERGEN')).toBe('match');
    expect(compareName('Jürgen Müller', 'MULLER', 'JURGEN')).toBe('match');
  });

  it('allows the last token of a field to be cut short by the line width', () => {
    expect(compareName('Maximilian Oberhauser-Wittgenstein', 'OBERHAUSER WITTGENST', 'MAXIMILIAN')).toBe('match');
  });

  it('gives partial when only the surname or only the first name agrees', () => {
    expect(compareName('Claire Dupont', 'DUPONT', 'AMELIE')).toBe('partial');
    expect(compareName('Amelie Martin', 'DUPONT', 'AMELIE')).toBe('partial');
  });

  it('does not let a short fragment match anything it is the start of', () => {
    expect(compareName('Annabelle Smith', 'SMITHSONIAN', 'AN')).not.toBe('match');
  });
});

describe('dates', () => {
  it('reads ISO and day-first dates, and refuses what it cannot place', () => {
    expect(typedDateToYymmdd('1985-03-14')).toBe('850314');
    expect(typedDateToYymmdd('14.03.1985')).toBe('850314');
    expect(typedDateToYymmdd('4/3/1985')).toBe('850304');
    expect(typedDateToYymmdd('March 14 1985')).toBeNull();
    expect(typedDateToYymmdd(null)).toBeNull();
  });

  it('treats the expiry date itself as still valid', () => {
    expect(expiryState('261025', NOW)).toBe('valid');
    expect(expiryState('261024', NOW)).toBe('expired');
    expect(expiryState(null, NOW)).toBe('unknown');
  });
});
