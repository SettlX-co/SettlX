import { nameSimilarity, tokens } from '../sanctions/names';
import { HIT_THRESHOLD, keysFor, type Hit, type Subject } from '../sanctions/screen';

/**
 * Politically exposed persons: the OpenSanctions PEP collection, read and
 * matched the way the sanctions lists are.
 *
 * A PEP is not a prohibited party. Anti-money-laundering rules ask for more
 * care with them (where their money comes from, who approves them), so a
 * match puts the application in front of a reviewer, who records why it is
 * or is not that person -- and never blocks a deal's funding on its own.
 *
 * ## The data
 *
 * `targets.simple.csv` from https://www.opensanctions.org/datasets/peps/,
 * about 720,000 people and 180 MB, refreshed daily. Too large to hold in
 * memory beside everything else this process does, so it is loaded into a
 * table (store.ts) and only the candidates for a name are read back.
 *
 * Licence: CC BY-NC 4.0. Free to evaluate; business use needs a data licence
 * from OpenSanctions (docs/Mainnet-Readiness.md, C8).
 */

export const PEP_URL = 'https://data.opensanctions.org/datasets/latest/peps/targets.simple.csv';

export interface PepEntry {
  /** OpenSanctions' entity id, so a reviewer can look the person up. */
  ref: string;
  names: string[];
  birthYears: number[];
  /** ISO alpha-2, upper case. */
  countries: string[];
  /** The source lists that make them a PEP: a parliament, a government directory... */
  positions: string;
  /** Lookup keys of every name (sanctions/screen.ts keysFor). */
  keys: string[];
}

const MAX_NAMES = 12;

/**
 * One CSV record to an entry, or null for what is not a person. `header` is
 * the file's first record: columns are found by name, not position.
 */
export function entryOf(header: string[], row: string[]): PepEntry | null {
  const col = (name: string) => row[header.indexOf(name)] ?? '';
  if (col('schema') !== 'Person') return null;
  const ref = col('id').trim();
  if (!ref) return null;
  const names = [...new Set([col('name'), ...col('aliases').split(';')].map((n) => n.trim()).filter(Boolean))].slice(0, MAX_NAMES);
  if (!names.length) return null;
  const birthYears = [...new Set(col('birth_date').split(';').map((d) => d.match(/\b(1[89]|20)\d{2}\b/)?.[0]).filter(Boolean).map(Number))];
  const countries = [...new Set(col('countries').split(';').map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)))];
  const keys = [...new Set(names.flatMap((n) => keysFor(tokens(n, 'person'))))];
  if (!keys.length) return null;
  return { ref, names, birthYears, countries, positions: col('dataset').slice(0, 400), keys };
}

/**
 * RFC 4180 records from a stream of text chunks, one record at a time: the
 * file is 180 MB, and reading it whole into one string would take the
 * process several hundred more. Quoted fields may hold commas, newlines and
 * doubled quotes; a record may straddle chunks.
 */
export async function* csvRecords(chunks: AsyncIterable<string>): AsyncGenerator<string[]> {
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  let quoteSeen = false; // a quote inside a quoted field: closing, or the first of ""
  for await (const chunk of chunks) {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (inQuotes) {
        if (quoteSeen) {
          quoteSeen = false;
          if (c === 34) { field += '"'; start = i + 1; continue; }
          inQuotes = false; // the quote closed the field; this character is outside it
          start = i;
        } else {
          if (c === 34) { field += chunk.slice(start, i); quoteSeen = true; start = i + 1; }
          continue;
        }
      }
      if (c === 34) { field += chunk.slice(start, i); inQuotes = true; start = i + 1; continue; }
      if (c === 44 || c === 10) {
        field += chunk.slice(start, i);
        row.push(field);
        field = '';
        start = i + 1;
        if (c === 10) { yield row; row = []; }
        continue;
      }
      if (c === 13) { field += chunk.slice(start, i); start = i + 1; }
    }
    field += chunk.slice(start);
  }
  if (field !== '' || row.length) { row.push(field); yield row; }
}

/**
 * The tokens of a name, each with its keys, for the candidate query: an
 * entry is a candidate when it shares keys with at least `need` different
 * tokens. One shared token ("MOHAMED") would bring back tens of thousands of
 * people; a match needs every token of the shorter name anyway.
 */
export function queryKeys(subject: Subject): { tokenOf: number[]; keys: string[]; need: number } | null {
  const t = tokens(subject.name, 'person');
  if (!t.length) return null;
  const tokenOf: number[] = [];
  const keys: string[] = [];
  t.forEach((tok, i) => { for (const k of keysFor([tok])) { tokenOf.push(i); keys.push(k); } });
  return { tokenOf, keys, need: Math.min(2, new Set(t).size) };
}

/** Score the candidates for one subject, best first, as screening hits. */
export function scoreCandidates(subject: Subject, candidates: Array<Pick<PepEntry, 'ref' | 'names' | 'birthYears' | 'countries' | 'positions'>>, max = 20): Hit[] {
  const mine = tokens(subject.name, 'person');
  const hits: Hit[] = [];
  for (const c of candidates) {
    let best = 0, bestName = '';
    for (const n of c.names) {
      const s = nameSimilarity(mine, tokens(n, 'person'), 'person');
      if (s > best) { best = s; bestName = n; }
    }
    if (best < HIT_THRESHOLD) continue;
    const birthYear: Hit['birthYear'] = !subject.birthYear || !c.birthYears.length ? 'unknown'
      : c.birthYears.some((y) => Math.abs(y - subject.birthYear!) <= 1) ? 'match' : 'differs';
    const nationality: Hit['nationality'] = !subject.nationality || !c.countries.length ? 'unknown'
      : c.countries.includes(subject.nationality) ? 'match' : 'differs';
    hits.push({
      source: 'PEP', ref: c.ref, listedName: bestName, screenedName: subject.name,
      score: Math.round(best * 1000) / 1000, programme: c.positions,
      birthYear, nationality, discounted: birthYear === 'differs',
    });
  }
  return hits.sort((a, b) => Number(a.discounted) - Number(b.discounted) || b.score - a.score).slice(0, max);
}
