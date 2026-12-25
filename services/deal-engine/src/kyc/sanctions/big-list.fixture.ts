import { SanctionsLists } from './lists';
import { SOURCES } from './sources';

/**
 * Run by sanctions.test.ts in a process of its own, under a small heap: three refreshes against a UK list the size of
 * the real one (50 MB, with names in non-Latin script), the first new, the second the same, the third changed. Prints
 * what each refresh said had changed, and the length of the longest text any Buffer was turned into. The other lists
 * answer 503. Every name is invented.
 */
let longest = 0;
const toString = Buffer.prototype.toString;
Buffer.prototype.toString = function (this: Buffer, ...args: any[]) {
  const text = toString.apply(this, args as any);
  longest = Math.max(longest, text.length);
  return text;
};

const HEAD = 'Report Date: 16-Oct-2026\nUnique ID,Name 6,Name 1,Name 2,Name 3,Name 4,Name 5,Name non-latin script,Designation Type,Regime Name,D.O.B,Nationality(/ies),Notes\n';
const NOTES = 'x'.repeat(2000);

function ukList(edition: string): Buffer {
  const rows: Buffer[] = [Buffer.from(HEAD)];
  for (let i = 0; i < 25_000; i++) {
    rows.push(Buffer.from(`RUS${i % 5000},SOKOLOV${i},Dmitri,,,,,\u0421\u043e\u043a\u043e\u043b\u043e\u0432,Individual,Russia,dd/mm/1966,(1) Russia,"${edition} ${NOTES}"\n`));
  }
  return Buffer.concat(rows);
}

async function main() {
  let edition = 'first';
  const answer = async (url: string) => (url === SOURCES.UK.urls[0]
    ? new Response(new Uint8Array(ukList(edition)))
    : new Response('', { status: 503 }));
  const lists = new SanctionsLists(null, answer as any, { info: () => undefined, warn: () => undefined }, 50);
  const said: string[][] = [];
  for (const next of ['first', 'first', 'second']) { edition = next; said.push(await lists.refresh()); }
  console.log(JSON.stringify({ said, longest }));
}

void main();
