import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LOCALES, WEB_SRC, localeOf } from './web-module.fixture';

/** Every sentence by its dotted key; the plural forms of one (key_one, key_few...) count as one key, a language having its own set. */
function sentences(l: (typeof LOCALES)[number]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const walk = (o: Record<string, unknown>, at: string) => {
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string') {
        const key = `${at}${k}`.replace(/_(zero|one|two|few|many|other)$/, '');
        out.set(key, [...(out.get(key) ?? []), v]);
      } else walk(v as Record<string, unknown>, `${at}${k}.`);
    }
  };
  walk(localeOf(l), '');
  return out;
}
const values = (s: string) => [...new Set([...s.matchAll(/\{\{\s*(\w+)/g)].map((m) => m[1]))].sort();

describe('the languages of the app', () => {
  const en = sentences('en');

  it.each(LOCALES.filter((l) => l !== 'en'))('%s has every sentence of the English, and no other', (l) => {
    const other = sentences(l);
    expect([...en.keys()].filter((k) => !other.has(k))).toEqual([]);
    expect([...other.keys()].filter((k) => !en.has(k))).toEqual([]);
  });

  it.each(LOCALES.filter((l) => l !== 'en'))('%s fills the same values in, and leaves no sentence empty', (l) => {
    const other = sentences(l);
    const off = [...en].filter(([k, forms]) => {
      const mine = other.get(k) ?? [];
      const wanted = new Set(forms.flatMap(values));
      return (mine.some((s) => s.trim() === '') && forms.every((s) => s.trim() !== '')) || mine.flatMap(values).some((v) => !wanted.has(v)) || [...wanted].some((v) => !mine.flatMap(values).includes(v));
    }).map(([k]) => k);
    expect(off).toEqual([]);
  });

  it('has every Bitcoin sentence the screens ask for, and none they do not', () => {
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [readFileSync(join(dir, e.name), 'utf8')] : []);
    const source = walk(WEB_SRC).join('\n');
    const asked = [...source.matchAll(/['"`](btc\.[A-Za-z_.]+)(\$\{)?/g)].map((m) => ({ key: m[1], prefix: !!m[2] }));
    const has = [...en.keys()].filter((k) => k.startsWith('btc.'));
    expect(asked.filter((a) => (a.prefix ? !has.some((k) => k.startsWith(a.key)) : !has.includes(a.key))).map((a) => a.key)).toEqual([]);
    expect(has.filter((k) => !asked.some((a) => (a.prefix ? k.startsWith(a.key) : k === a.key)))).toEqual([]);
  });
});
