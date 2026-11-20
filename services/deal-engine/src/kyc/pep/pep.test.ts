import { csvRecords, entryOf, queryKeys, scoreCandidates } from './pep';

async function* chunks(...parts: string[]) { for (const p of parts) yield p; }
async function all(it: AsyncIterable<string[]>) { const out: string[][] = []; for await (const r of it) out.push(r); return out; }

const HEADER = ['id', 'schema', 'name', 'aliases', 'birth_date', 'countries', 'addresses', 'identifiers', 'sanctions', 'phones', 'emails', 'program_ids', 'dataset', 'first_seen', 'last_seen', 'last_change'];
const row = (o: Partial<Record<string, string>>) => HEADER.map((h) => o[h] ?? '');

describe('reading the OpenSanctions CSV as a stream', () => {
  it('quoted commas, newlines and doubled quotes, with records split anywhere across chunks', async () => {
    const text = '"a","b,c","d ""e"""\n"line\nbreak",plain,""\r\nlast,"x",y';
    // Every split point, so no boundary case is missed.
    for (let i = 1; i < text.length; i++) {
      expect(await all(csvRecords(chunks(text.slice(0, i), text.slice(i))))).toEqual([
        ['a', 'b,c', 'd "e"'],
        ['line\nbreak', 'plain', ''],
        ['last', 'x', 'y'],
      ]);
    }
  });
});

describe('a PEP entry', () => {
  it('is a person with every name, birth year and country, and lookup keys', () => {
    const e = entryOf(HEADER, row({
      id: 'NK-1', schema: 'Person', name: 'Jorge Fernando Magalhães da Costa', aliases: 'Jorge Costa;Jorge Costa',
      birth_date: '1961-03-02;1961', countries: 'pt;xx-bad', dataset: 'Portugal Members of the Assembly',
    }))!;
    expect(e.ref).toBe('NK-1');
    expect(e.names).toEqual(['Jorge Fernando Magalhães da Costa', 'Jorge Costa']);
    expect(e.birthYears).toEqual([1961]);
    expect(e.countries).toEqual(['PT']);
    expect(e.positions).toBe('Portugal Members of the Assembly');
    expect(e.keys).toEqual(expect.arrayContaining(['=JORGE', '=COSTA']));
  });

  it('anything that is not a person, or has no name, is left out', () => {
    expect(entryOf(HEADER, row({ id: 'NK-2', schema: 'Organization', name: 'Ministry' }))).toBeNull();
    expect(entryOf(HEADER, row({ id: 'NK-3', schema: 'Person', name: '' }))).toBeNull();
  });
});

describe('screening a name against PEP candidates', () => {
  const jorge = { ref: 'NK-1', names: ['Jorge Fernando Magalhaes da Costa', 'Jorge Costa'], birthYears: [1961], countries: ['PT'], positions: 'Portugal Members of the Assembly' };

  it('a name needs two of its tokens to share keys with a candidate, so one common name part brings back no one', () => {
    expect(queryKeys({ kind: 'person', name: 'Jorge Costa' })!.need).toBe(2);
    expect(queryKeys({ kind: 'person', name: 'Madonna' })!.need).toBe(1);
  });

  it('a close name is a hit; a birth year two years off discounts it', () => {
    const [hit] = scoreCandidates({ kind: 'person', name: 'Jorge Costa', birthYear: 1961, nationality: 'PT' }, [jorge]);
    expect(hit).toMatchObject({ source: 'PEP', ref: 'NK-1', birthYear: 'match', nationality: 'match', discounted: false });
    const [other] = scoreCandidates({ kind: 'person', name: 'Jorge Costa', birthYear: 1990 }, [jorge]);
    expect(other.discounted).toBe(true);
  });

  it('a different person sharing one name part is no hit', () => {
    expect(scoreCandidates({ kind: 'person', name: 'Maria Costa' }, [jorge])).toEqual([]);
  });
});
