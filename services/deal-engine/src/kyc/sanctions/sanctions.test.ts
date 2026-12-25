import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { csvRows, parseCsv, parseOfac, parseUn, parseEu, parseUk, SOURCES, type SanctionEntry } from './sources';
import { nameSimilarity, tokens, jaroWinkler } from './names';
import { SanctionsIndex } from './screen';
import { SanctionsLists } from './lists';
import { screenApplicant } from './applicant';

// Every listed name below is invented. The formats are the publishers' own.

const OFAC_SDN = [
  '9001,"ZAHRANI, Faisal Ahmed","individual","SDGT",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"DOB 12 Mar 1975; POB Jeddah; nationality Saudi Arabia."',
  '9002,"NORTHWIND TRADING CO., LTD.",-0- ,"IRAN",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"Website example.test."',
  '9003,"SEA PEARL",vessel,"IRAN",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
].join('\n');
const OFAC_ALT = '9001,101,"aka","AL-ZAHRANI, Faysal",-0- \n9002,102,"fka","NORTH WIND TRADING",-0- ';

const UN_XML = `<?xml version="1.0" encoding="UTF-8"?><CONSOLIDATED_LIST><INDIVIDUALS>
<INDIVIDUAL><DATAID>1</DATAID><FIRST_NAME>OMAR</FIRST_NAME><SECOND_NAME>KHALID</SECOND_NAME><THIRD_NAME>HASSAN</THIRD_NAME>
<UN_LIST_TYPE>Al-Qaida</UN_LIST_TYPE><REFERENCE_NUMBER>QDi.900</REFERENCE_NUMBER>
<NATIONALITY><VALUE>Yemen</VALUE></NATIONALITY>
<INDIVIDUAL_ALIAS><QUALITY>Good</QUALITY><ALIAS_NAME>Umar Khaled</ALIAS_NAME></INDIVIDUAL_ALIAS>
<INDIVIDUAL_DATE_OF_BIRTH><TYPE_OF_DATE>EXACT</TYPE_OF_DATE><YEAR>1968</YEAR></INDIVIDUAL_DATE_OF_BIRTH></INDIVIDUAL>
</INDIVIDUALS><ENTITIES><ENTITY><DATAID>2</DATAID><FIRST_NAME>CRESCENT RELIEF &amp; AID</FIRST_NAME>
<UN_LIST_TYPE>Al-Qaida</UN_LIST_TYPE><REFERENCE_NUMBER>QDe.900</REFERENCE_NUMBER>
<ENTITY_ALIAS><QUALITY>a.k.a.</QUALITY><ALIAS_NAME>CRA</ALIAS_NAME></ENTITY_ALIAS></ENTITY></ENTITIES></CONSOLIDATED_LIST>`;

const EU_HEAD = 'fileGenerationDate;Entity_LogicalId;Entity_EU_ReferenceNumber;Entity_UnitedNationId;Entity_DesignationDate;Entity_DesignationDetails;Entity_Remark;Entity_SubjectType;Entity_SubjectType_ClassificationCode;Entity_Regulation_Type;Entity_Regulation_OrganisationType;Entity_Regulation_PublicationDate;Entity_Regulation_EntryIntoForceDate;Entity_Regulation_NumberTitle;Entity_Regulation_Programme;Entity_Regulation_PublicationUrl;NameAlias_LastName;NameAlias_FirstName;NameAlias_MiddleName;NameAlias_WholeName;BirthDate_BirthDate;BirthDate_Year;Citizenship_CountryIso2Code';
const EU_ROWS = [
  '2026-10-23;5001;EU.1;;;;;P;person;;;;;;RUS;;PETROV;Ivan;Sergeyevich;Ivan Sergeyevich PETROV;1970-05-04;1970;RU',
  '2026-10-23;5001;EU.1;;;;;P;person;;;;;;RUS;;;;;Иван Сергеевич Петров;;;',
  '2026-10-23;5002;EU.2;;;;;E;enterprise;;;;;;RUS;;;;;Volga Shipping Holdings JSC;;;',
];
const EU_CSV = '﻿' + [EU_HEAD, ...EU_ROWS].join('\n');

const UK_CSV = [
  'Report Date: 16-Oct-2026',
  'Last Updated,Unique ID,OFSI Group ID,UN Reference Number,Name 6,Name 1,Name 2,Name 3,Name 4,Name 5,Name type,Alias strength,Title,Name non-latin script,Non-latin script type,Non-latin script language,Regime Name,Designation Type,Designation source,Sanctions Imposed,Other Information,UK Statement of Reasons,D.O.B,Nationality(/ies)',
  '01/01/2026,RUS9001,1,,SOKOLOV,Dmitri,Andreevich,,,,Primary name,,,,,,Russia,Individual,UK,Asset freeze,"Note, with a comma",,dd/mm/1966,(1) Russia',
  '01/01/2026,RUS9001,1,,SOKOLOFF,Dmitry,,,,,Alias,Good,,,,,Russia,Individual,UK,Asset freeze,,,dd/mm/1966,(1) Russia',
  '01/01/2026,RUS9002,2,,ARCTIC METALS LIMITED,,,,,,Primary name,,,,,,Russia,Entity,UK,Asset freeze,,,,',
].join('\n');

describe('reading the lists', () => {
  it('parses quoted CSV fields holding commas, quotes and newlines', () => {
    expect(parseCsv('a,"b, c","say ""hi""","two\nlines"\nx,y')).toEqual([
      ['a', 'b, c', 'say "hi"', 'two\nlines'], ['x', 'y'],
    ]);
  });

  // A file is read from its bytes a piece at a time: a piece may end inside a character, or between the two quotes of "".
  it('reads the same rows from the bytes of a file, wherever its pieces are cut', () => {
    const text = '\ufeffa,"b, c","say ""hi""","two\r\nlines"\r\n\u0418\u0432\u0430\u043d,\ud83d\ude00,"","""",z"q\r\nlast,"open""';
    const whole = [...csvRows(text)];
    expect(whole[0]).toEqual(['a', 'b, c', 'say "hi"', 'two\r\nlines']);
    expect(whole[1]).toEqual(['\u0418\u0432\u0430\u043d', '\ud83d\ude00', '', '"', 'zq\r\nlast,open']);
    const bytes = Buffer.from(text, 'utf8');
    for (let piece = 1; piece <= bytes.length; piece++) expect([...csvRows(bytes, ',', piece)]).toEqual(whole);
  });

  it('reads OFAC: names, aliases, birth year and nationality from the remarks', () => {
    const e = parseOfac([OFAC_SDN, ''], [OFAC_ALT, '']);
    const p = e.find((x) => x.ref === 'OFAC 9001')!;
    expect(p).toMatchObject({ kind: 'person', birthYears: [1975], nationalities: ['SA'], programme: 'SDGT' });
    expect(p.names).toEqual(['ZAHRANI, Faisal Ahmed', 'AL-ZAHRANI, Faysal']);
    expect(e.find((x) => x.ref === 'OFAC 9002')!.kind).toBe('entity');
    expect(e.find((x) => x.ref === 'OFAC 9003')!.kind).toBe('other');
  });

  it('reads the UN XML, with aliases, entity names and escaped characters', () => {
    const e = parseUn(UN_XML);
    expect(e.find((x) => x.ref === 'UN QDi.900')).toMatchObject({
      kind: 'person', names: ['OMAR KHALID HASSAN', 'Umar Khaled'], birthYears: [1968], nationalities: ['YE'],
    });
    expect(e.find((x) => x.ref === 'UN QDe.900')!.names).toContain('CRESCENT RELIEF & AID');
  });

  it('reads the EU file, grouping its one-row-per-name layout by entity', () => {
    const e = parseEu(EU_CSV);
    const p = e.find((x) => x.ref === 'EU 5001')!;
    expect(p.kind).toBe('person');
    expect(p.names).toHaveLength(2);
    expect(p.birthYears).toEqual([1970]);
    expect(p.nationalities).toEqual(['RU']);
    expect(e.find((x) => x.ref === 'EU 5002')!.kind).toBe('entity');
  });

  it('reads the UK file from below its report-date line, aliases included', () => {
    const e = parseUk(UK_CSV);
    const p = e.find((x) => x.ref === 'UK RUS9001')!;
    expect(p.names).toEqual(['Dmitri Andreevich SOKOLOV', 'Dmitry SOKOLOFF']);
    expect(p).toMatchObject({ kind: 'person', birthYears: [1966], nationalities: ['RU'] });
    expect(e.find((x) => x.ref === 'UK RUS9002')!.kind).toBe('entity');
  });

  it('refuses a file whose expected columns are missing, rather than reading nothing', () => {
    expect(() => parseEu('a;b;c\n1;2;3')).toThrow('expected columns');
    expect(() => parseUk('just,a,file')).toThrow('header row');
  });
});

describe('matching names', () => {
  it('ignores word order, accents, and particles', () => {
    expect(nameSimilarity(tokens('Faisal Ahmed al-Zahrani', 'person'), tokens('ZAHRANI, Faisal Ahmed', 'person'))).toBeGreaterThanOrEqual(0.95);
    expect(nameSimilarity(tokens('Ivan Petróv', 'person'), tokens('PETROV Ivan', 'person'))).toBe(1);
  });

  it('matches transliterations that differ from the first vowel on', () => {
    expect(nameSimilarity(tokens('Muhammad Hussein', 'person'), tokens('Mohammed Husayn', 'person'))).toBeGreaterThanOrEqual(0.9);
    expect(nameSimilarity(tokens('Dmitry Sokolov', 'person'), tokens('Dmitri Sokoloff', 'person'))).toBeGreaterThanOrEqual(0.9);
  });

  it('does not match on one shared common name', () => {
    expect(nameSimilarity(tokens('Ivan Smith', 'person'), tokens('Ivan Sergeyevich Petrov', 'person'))).toBe(0);
    expect(nameSimilarity(tokens('Omar', 'person'), tokens('Omar Khalid Hassan', 'person'))).toBe(0);
  });

  it('ignores corporate suffixes', () => {
    expect(nameSimilarity(tokens('Northwind Trading Limited', 'entity'), tokens('NORTHWIND TRADING CO., LTD.', 'entity'), 'entity')).toBe(1);
  });

  // Found on the real lists: generic words alone matched a dozen listed firms.
  it('does not match a company on the generic words of its name', () => {
    expect(nameSimilarity(tokens('Shenzhen Electronics Co Ltd', 'entity'),
      tokens('SHENZHEN JINGHON ELECTRONICS LIMITED', 'entity'), 'entity')).toBeLessThan(0.9);
  });

  it('computes Jaro-Winkler as published', () => {
    expect(jaroWinkler('MARTHA', 'MARHTA')).toBeCloseTo(0.961, 3);
    expect(jaroWinkler('DIXON', 'DICKSONX')).toBeCloseTo(0.813, 3);
  });
});

const ALL: SanctionEntry[] = [
  ...parseOfac([OFAC_SDN, ''], [OFAC_ALT, '']), ...parseUn(UN_XML), ...parseEu(EU_CSV), ...parseUk(UK_CSV),
];

describe('screening', () => {
  const index = new SanctionsIndex(ALL);

  it('finds a listed person under an alias spelling', () => {
    const hits = index.screen({ kind: 'person', name: 'Faysal Zahrani', birthYear: 1975, nationality: 'SA' });
    expect(hits[0]).toMatchObject({ ref: 'OFAC 9001', birthYear: 'match', nationality: 'match', discounted: false });
  });

  // The most common false positive in screening: same name, different person.
  it('discounts a name match whose listed birth year is far from the applicant\'s', () => {
    const hits = index.screen({ kind: 'person', name: 'Dmitry Sokolov', birthYear: 1991, nationality: 'FR' });
    expect(hits[0]).toMatchObject({ ref: 'UK RUS9001', birthYear: 'differs', nationality: 'differs', discounted: true });
  });

  it('screens companies only against listed entities', () => {
    expect(index.screen({ kind: 'entity', name: 'Volga Shipping Holdings' })[0].ref).toBe('EU 5002');
    expect(index.screen({ kind: 'person', name: 'Volga Shipping Holdings' })).toEqual([]);
  });

  it('never screens against ships and aircraft', () => {
    expect(index.screen({ kind: 'entity', name: 'Sea Pearl' })).toEqual([]);
  });

  it('finds nothing for an ordinary name', () => {
    expect(index.screen({ kind: 'person', name: 'Amélie Dupont', birthYear: 1985, nationality: 'FR' })).toEqual([]);
  });
});

function fakeFetch(files: Record<string, string>, failing = new Set<string>()) {
  return async (url: string) => {
    const host = new URL(url).host;
    if (failing.has(host)) return new Response('down', { status: 503 });
    return new Response(files[url] ?? '', { status: 200 });
  };
}

const FILES: Record<string, string> = {
  [SOURCES.OFAC.urls[0]]: OFAC_SDN, [SOURCES.OFAC.urls[1]]: OFAC_ALT,
  [SOURCES.OFAC.urls[2]]: '', [SOURCES.OFAC.urls[3]]: '',
  [SOURCES.UN.urls[0]]: UN_XML, [SOURCES.EU.urls[0]]: EU_CSV, [SOURCES.UK.urls[0]]: UK_CSV,
};
const quiet = { info: () => undefined, warn: () => undefined };

describe('keeping the lists', () => {
  it('reports every list changed on first load, and none on an identical refresh', async () => {
    const lists = new SanctionsLists(null, fakeFetch(FILES), quiet, 1);
    expect(await lists.refresh()).toEqual(['OFAC', 'UN', 'EU', 'UK']);
    expect(lists.ready).toBe(true);
    expect(await lists.refresh()).toEqual([]);
  });

  // The digests saved by earlier versions must still mean "unchanged", or a deploy screens everyone again.
  it('identifies a list by the digest of its files joined by a NUL, as saved copies are', async () => {
    const lists = new SanctionsLists(null, fakeFetch(FILES), quiet, 1);
    await lists.refresh();
    const digest = (files: string[]) => createHash('sha256').update(files.join('\u0000')).digest('hex');
    const of = (id: string) => lists.lists().find((l) => l.source === id)!.sha256;
    expect(of('OFAC')).toBe(digest([OFAC_SDN, OFAC_ALT, '', '']));
    expect(of('EU')).toBe(digest([EU_CSV]));
  });

  // On the devnet, 2026-12-25: the UK file is 50 MB, twice that as text. Every refresh turned it into text, changed or
  // not, and ran the engine out of heap; started again, it downloaded it again, and stopped again, fourteen times.
  // Node 22, which the engine runs on, keeps such a text on the heap; Node 24 does not, hence the second figure.
  it('refreshes a 50 MB list within a small heap, new, unchanged and changed, never as one text', () => {
    const out = execFileSync(process.execPath,
      ['--max-old-space-size=90', '--import', 'tsx', join(__dirname, 'big-list.fixture.ts')],
      { cwd: join(__dirname, '..', '..', '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const { said, longest } = JSON.parse(out);
    expect(said).toEqual([['UK'], [], ['UK']]);
    expect(longest).toBeLessThan(1_000_000);
  }, 90_000);

  it('keeps the last good copy of a list whose publisher is down, and says so', async () => {
    const lists = new SanctionsLists(null, fakeFetch(FILES), quiet, 1);
    await lists.refresh();
    const down = new SanctionsLists(null, fakeFetch(FILES, new Set(['scsanctions.un.org'])), quiet, 1);
    (down as any).entries = (lists as any).entries;
    (down as any).status = (lists as any).status;
    await down.refresh();
    const un = down.lists().find((l) => l.source === 'UN')!;
    expect(un.entries).toBeGreaterThan(0);
    expect(un.lastError).toContain('503');
  });

  // Found on the server: the sandbox refused the folder, and the refresh
  // threw before anyone was screened.
  it('still uses lists it could not save to disk', async () => {
    const lists = new SanctionsLists(' not-a-path', fakeFetch(FILES), quiet, 1);
    expect(await lists.refresh()).toEqual(['OFAC', 'UN', 'EU', 'UK']);
    expect(lists.ready).toBe(true);
  });

  it('refuses a download that parses to almost nothing', async () => {
    const lists = new SanctionsLists(null, fakeFetch(FILES), quiet, 50);
    await lists.refresh();
    expect(lists.ready).toBe(false);
    expect(lists.lists().every((l) => l.lastError?.includes('refusing'))).toBe(true);
  });
});

describe('screening an application', () => {
  it('is unavailable, not clear, until every list has loaded', () => {
    const lists = new SanctionsLists(null, fakeFetch({}), quiet, 1);
    const r = screenApplicant(lists, { legalName: 'Amélie Dupont', companyName: null, dateOfBirth: '1985-03-14', countryCode: 'FR' });
    expect(r.status).toBe('unavailable');
  });

  it('puts the application under review on a match, and clears an ordinary one', async () => {
    const lists = new SanctionsLists(null, fakeFetch(FILES), quiet, 1);
    await lists.refresh();
    const flagged = screenApplicant(lists, {
      legalName: 'Bob Jones', companyName: 'Northwind Trading Ltd', dateOfBirth: null, countryCode: 'GB',
    });
    expect(flagged.status).toBe('review');
    expect(flagged.hits[0].ref).toBe('OFAC 9002');
    const clear = screenApplicant(lists, { legalName: 'Amélie Dupont', companyName: 'Dupont Négoce SARL', dateOfBirth: '1985-03-14', countryCode: 'FR' });
    expect(clear.status).toBe('clear');
  });

  // A passport can say Ivan where the applicant typed "John".
  it('also screens the name read off the document', async () => {
    const lists = new SanctionsLists(null, fakeFetch(FILES), quiet, 1);
    await lists.refresh();
    const r = screenApplicant(lists, {
      legalName: 'John Peters', companyName: null, dateOfBirth: '1970-05-04', countryCode: 'RU',
      documentCheck: { state: 'done', mrz: { firstName: 'IVAN', lastName: 'PETROV' } },
    });
    expect(r.status).toBe('review');
    expect(r.hits[0]).toMatchObject({ ref: 'EU 5001', screenedName: 'IVAN PETROV', birthYear: 'match' });
  });
});
