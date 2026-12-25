import { StringDecoder } from 'node:string_decoder';
import countries from 'i18n-iso-countries';
import en from 'i18n-iso-countries/langs/en.json';

/**
 * The four official consolidated lists, each in its publisher's own format,
 * read into one shape.
 *
 * Downloaded straight from the publishers. No aggregator sits in between:
 * the screen answers to these lists, so it reads these lists.
 */

countries.registerLocale(en);

export type SourceId = 'OFAC' | 'UN' | 'EU' | 'UK';

export interface SanctionEntry {
  source: SourceId;
  /** The publisher's own reference, so a reviewer can look the entry up. */
  ref: string;
  kind: 'person' | 'entity' | 'other';
  names: string[];
  birthYears: number[];
  /** ISO alpha-2. */
  nationalities: string[];
  programme: string;
}

export const SOURCES: Record<SourceId, { label: string; urls: string[] }> = {
  OFAC: {
    label: 'US Treasury OFAC (SDN and consolidated non-SDN)',
    urls: [
      'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV',
      'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ALT.CSV',
      'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_PRIM.CSV',
      'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_ALT.CSV',
    ],
  },
  UN: {
    label: 'UN Security Council consolidated list',
    urls: ['https://scsanctions.un.org/resources/xml/en/consolidated.xml'],
  },
  EU: {
    label: 'EU consolidated financial sanctions list',
    // The token is the public one the Commission publishes for this file.
    urls: ['https://webgate.ec.europa.eu/fsd/fsf/public/files/csvFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw'],
  },
  UK: {
    label: 'UK Sanctions List (FCDO)',
    urls: ['https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv'],
  },
};

// ---------------------------------------------------------------- CSV

/** A file's text, a piece at a time: a character cut by the end of a piece comes with the next. */
function* pieces(file: string | Buffer, bytes: number): Generator<string> {
  if (typeof file === 'string') { yield file; return; }
  const decoder = new StringDecoder('utf8');
  for (let at = 0; at < file.length; at += bytes) yield decoder.write(file.subarray(at, at + bytes));
  yield decoder.end();
}

/**
 * RFC 4180: quoted fields may hold the delimiter, quotes ("") and newlines.
 *
 * Yields one row at a time. The UK file is 50 MB; turning it into one array
 * of rows first took the process past 1.5 GB, on a server the API shares.
 * Given the file's bytes, it does not make one text of them either: twice
 * the file's size on the heap, which stopped the engine.
 */
export function* csvRows(file: string | Buffer, delimiter = ',', pieceBytes = 1 << 16): Generator<string[]> {
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let closing = false; // a quote was read in a quoted field: its end, unless another follows
  let first = true;
  for (const s of pieces(file, pieceBytes)) {
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (first) { first = false; if (c === '\ufeff') continue; }
      if (closing) {
        closing = false;
        if (c === '"') { field += '"'; continue; }
        quoted = false;
      }
      if (quoted) {
        if (c === '"') closing = true; else field += c;
        continue;
      }
      if (c === '"') quoted = true;
      else if (c === delimiter) { row.push(field); field = ''; }
      else if (c === '\n') { row.push(field); yield row; row = []; field = ''; }
      else if (c !== '\r') field += c;
    }
  }
  if (field || row.length) { row.push(field); yield row; }
}

export function parseCsv(text: string, delimiter = ','): string[][] {
  return [...csvRows(text, delimiter)];
}

const clean = (s: string | undefined) => (s ?? '').trim().replace(/^-0-$/, '').trim();

function countryToAlpha2(s: string): string | null {
  const t = s.trim();
  if (!t) return null;
  if (/^[A-Z]{2}$/.test(t)) return t;
  return countries.getAlpha2Code(t, 'en') ?? null;
}

function years(text: string): number[] {
  return [...new Set([...text.matchAll(/\b(19|20)\d{2}\b/g)].map((m) => Number(m[0])))];
}

function addTo(map: Map<string, SanctionEntry>, key: string, make: () => SanctionEntry): SanctionEntry {
  let e = map.get(key);
  if (!e) { e = make(); map.set(key, e); }
  return e;
}

function finish(map: Map<string, SanctionEntry>): SanctionEntry[] {
  return [...map.values()].map((e) => ({
    ...e,
    names: [...new Set(e.names.filter(Boolean))],
    birthYears: [...new Set(e.birthYears)],
    nationalities: [...new Set(e.nationalities)],
  })).filter((e) => e.names.length > 0);
}

// ---------------------------------------------------------------- OFAC

/**
 * SDN.CSV / CONS_PRIM.CSV: ent_num, name, type, programme, ..., remarks.
 * ALT.CSV / CONS_ALT.CSV: ent_num, alt_num, alt_type, alt_name, remarks.
 * Individuals are written "SURNAME, Given Names"; order does not matter to
 * the matcher. Birth dates and nationality live in the remarks text.
 */
export function parseOfac(primaries: Array<string | Buffer>, aliases: Array<string | Buffer>): SanctionEntry[] {
  const map = new Map<string, SanctionEntry>();
  for (const csv of primaries) {
    for (const r of csvRows(csv)) {
      const id = clean(r[0]);
      if (!id || !clean(r[1])) continue;
      const type = clean(r[2]).toLowerCase();
      const remarks = clean(r[11]);
      const dob = [...remarks.matchAll(/DOB ([^;]+)/g)].map((m) => m[1]).join(' ');
      // "nationality Saudi Arabia." -- a remark may end with a full stop.
      const nat = [...remarks.matchAll(/(?:nationality|citizen) ([A-Za-z ,'-]+?)\.?(?:;|$)/gi)]
        .map((m) => countryToAlpha2(m[1])).filter((x): x is string => !!x);
      map.set(id, {
        source: 'OFAC', ref: `OFAC ${id}`,
        kind: type === 'individual' ? 'person' : type === '' ? 'entity' : 'other',
        names: [clean(r[1])], birthYears: years(dob), nationalities: nat, programme: clean(r[3]),
      });
    }
  }
  for (const csv of aliases) {
    for (const r of csvRows(csv)) {
      const e = map.get(clean(r[0]));
      if (e && clean(r[3])) e.names.push(clean(r[3]));
    }
  }
  return finish(map);
}

// ---------------------------------------------------------------- UN

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, n) => XML_ENTITIES[n]).trim();
const tagValues = (block: string, tag: string) =>
  [...block.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))].map((m) => unescape(m[1])).filter(Boolean);

/**
 * consolidated.xml: INDIVIDUAL and ENTITY blocks of flat elements. Read with
 * patterns rather than a general XML parser: the structure is fixed and
 * shallow, and the service needs no dependency for it.
 */
export function parseUn(xml: string): SanctionEntry[] {
  const map = new Map<string, SanctionEntry>();
  for (const [tag, kind] of [['INDIVIDUAL', 'person'], ['ENTITY', 'entity']] as const) {
    for (const m of xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))) {
      const b = m[1];
      const ref = tagValues(b, 'REFERENCE_NUMBER')[0] ?? tagValues(b, 'DATAID')[0];
      if (!ref) continue;
      const parts = ['FIRST_NAME', 'SECOND_NAME', 'THIRD_NAME', 'FOURTH_NAME'].flatMap((t) => tagValues(b, t));
      const dobBlocks = [...b.matchAll(/<INDIVIDUAL_DATE_OF_BIRTH>([\s\S]*?)<\/INDIVIDUAL_DATE_OF_BIRTH>/g)].map((x) => x[1]).join(' ');
      const natBlock = (b.match(/<NATIONALITY>([\s\S]*?)<\/NATIONALITY>/) ?? [])[1] ?? '';
      const e = addTo(map, `UN ${ref}`, () => ({
        source: 'UN', ref: `UN ${ref}`, kind, names: [], birthYears: [], nationalities: [],
        programme: tagValues(b, 'UN_LIST_TYPE')[0] ?? '',
      }));
      e.names.push(parts.join(' '), ...tagValues(b, 'ALIAS_NAME'));
      e.birthYears.push(...years(dobBlocks));
      e.nationalities.push(...tagValues(natBlock, 'VALUE').map(countryToAlpha2).filter((x): x is string => !!x));
    }
  }
  return finish(map);
}

// ---------------------------------------------------------------- EU

/** One row per name, birth date, citizenship...; grouped by Entity_LogicalId. */
export function parseEu(csv: string | Buffer): SanctionEntry[] {
  const rows = csvRows(csv, ';');
  const h = rows.next().value ?? [];
  const col = (name: string) => h.indexOf(name);
  const [ID, TYPE, WHOLE, PROG, BIRTH, YEAR, CITIZEN] = [
    col('Entity_LogicalId'), col('Entity_SubjectType'), col('NameAlias_WholeName'),
    col('Entity_Regulation_Programme'), col('BirthDate_BirthDate'), col('BirthDate_Year'),
    col('Citizenship_CountryIso2Code'),
  ];
  if ([ID, TYPE, WHOLE].some((i) => i < 0)) throw new Error('EU list: expected columns are missing');
  const map = new Map<string, SanctionEntry>();
  for (const r of rows) {
    const id = clean(r[ID]);
    if (!id) continue;
    const type = clean(r[TYPE]).toUpperCase();
    const e = addTo(map, id, () => ({
      source: 'EU', ref: `EU ${id}`,
      kind: type === 'P' || type === 'PERSON' ? 'person' : type === 'E' || type === 'ENTERPRISE' ? 'entity' : 'other',
      names: [], birthYears: [], nationalities: [], programme: clean(r[PROG]),
    }));
    e.names.push(clean(r[WHOLE]));
    e.birthYears.push(...years(`${clean(r[BIRTH])} ${clean(r[YEAR])}`));
    const c = clean(r[CITIZEN]);
    if (/^[A-Z]{2}$/.test(c) && c !== '00') e.nationalities.push(c);
  }
  return finish(map);
}

// ---------------------------------------------------------------- UK

/**
 * UK-Sanctions-List.csv: a report-date line, then a header, then one row per
 * name. Name 6 is the surname (or the whole name of an entity), Name 1-5
 * the rest.
 */
export function parseUk(csv: string | Buffer): SanctionEntry[] {
  const rows = csvRows(csv);
  // Not `for...of` with `break`: breaking out of it closes the generator,
  // and the rows below the header would never be read.
  let h: string[] | undefined;
  for (let next = rows.next(); !next.done; next = rows.next()) {
    if (next.value.includes('Unique ID')) { h = next.value; break; }
  }
  if (!h) throw new Error('UK list: header row not found');
  const col = (name: string) => h!.indexOf(name);
  const [ID, TYPE, REGIME, DOB, NAT] = [
    col('Unique ID'), col('Designation Type'), col('Regime Name'), col('D.O.B'), col('Nationality(/ies)'),
  ];
  const nameCols = ['Name 1', 'Name 2', 'Name 3', 'Name 4', 'Name 5', 'Name 6'].map(col);
  if ([ID, TYPE].some((i) => i < 0) || nameCols.some((i) => i < 0)) throw new Error('UK list: expected columns are missing');
  const map = new Map<string, SanctionEntry>();
  for (const r of rows) {
    const id = clean(r[ID]);
    if (!id) continue;
    const type = clean(r[TYPE]).toLowerCase();
    const e = addTo(map, id, () => ({
      source: 'UK', ref: `UK ${id}`,
      kind: type === 'individual' ? 'person' : type === 'entity' ? 'entity' : 'other',
      names: [], birthYears: [], nationalities: [], programme: clean(r[REGIME]),
    }));
    e.names.push(nameCols.map((i) => clean(r[i])).filter(Boolean).join(' '));
    e.birthYears.push(...years(clean(r[DOB])));
    for (const n of clean(r[NAT]).split(/[,;]|\(\d+\)/)) {
      const a2 = countryToAlpha2(n);
      if (a2) e.nationalities.push(a2);
    }
  }
  return finish(map);
}
