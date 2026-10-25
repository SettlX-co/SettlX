/**
 * Name handling for sanctions screening: one normal form for every list and
 * every applicant, and a similarity that tolerates transliteration.
 *
 * Sanctioned names arrive transliterated by four different administrations
 * (MOHAMMED, MUHAMMAD, MOHAMED), in either order (surname first on OFAC,
 * given names first elsewhere), with or without particles and corporate
 * suffixes. Exact comparison would miss most real matches, so names are
 * reduced to tokens and compared token by token with Jaro-Winkler, which
 * rewards shared prefixes -- the part of a transliterated name that varies
 * least.
 */

const TWO_LETTER: Record<string, string> = {
  Ä: 'AE', Ö: 'OE', Ü: 'UE', ß: 'SS', Å: 'AA', Æ: 'AE', Ø: 'OE', Œ: 'OE', Þ: 'TH',
};

/** Words that say nothing about WHO a company is. */
const ENTITY_NOISE = new Set([
  'LTD', 'LIMITED', 'LLC', 'LLP', 'INC', 'INCORPORATED', 'CORP', 'CORPORATION', 'CO', 'COMPANY',
  'PLC', 'SA', 'SARL', 'SAS', 'GMBH', 'AG', 'BV', 'NV', 'SPA', 'SRL', 'JSC', 'PJSC', 'OJSC', 'CJSC',
  'OOO', 'OAO', 'ZAO', 'FZE', 'FZCO', 'FZC', 'PTE', 'PTY', 'THE', 'AND', 'OF', 'FOR', 'GROUP', 'HOLDING', 'HOLDINGS',
]);

/** Particles that are spelled, joined and dropped inconsistently across lists. */
const PERSON_NOISE = new Set(['AL', 'EL', 'BIN', 'BEN', 'IBN', 'ABU', 'DE', 'DA', 'DI', 'VAN', 'VON', 'DER', 'LA', 'LE', 'MR', 'MRS', 'DR']);

export type Kind = 'person' | 'entity';

export function tokens(name: string, kind: Kind): string[] {
  const upper = name.toUpperCase().replace(/[ÄÖÜßÅÆØŒÞ]/g, (c) => TWO_LETTER[c] ?? c);
  const plain = upper.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9]+/g, ' ').trim();
  if (!plain) return [];
  const noise = kind === 'entity' ? ENTITY_NOISE : PERSON_NOISE;
  const all = plain.split(' ');
  const kept = all.filter((t) => !noise.has(t) && (kind === 'entity' || t.length > 1));
  // A name made entirely of noise words ("THE COMPANY") keeps them, rather
  // than vanishing and matching nothing -- or everything.
  return kept.length > 0 ? kept : all;
}

export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  const la = a.length, lb = b.length;
  if (!la || !lb) return 0;
  const window = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const ma = new Array<boolean>(la).fill(false);
  const mb = new Array<boolean>(lb).fill(false);
  let matches = 0;
  for (let i = 0; i < la; i++) {
    for (let j = Math.max(0, i - window); j < Math.min(lb, i + window + 1); j++) {
      if (mb[j] || a[i] !== b[j]) continue;
      ma[i] = mb[j] = true;
      matches++;
      break;
    }
  }
  if (!matches) return 0;
  let t = 0, k = 0;
  for (let i = 0; i < la; i++) {
    if (!ma[i]) continue;
    while (!mb[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const jaro = (matches / la + matches / lb + (matches - t / 2) / matches) / 3;
  let prefix = 0;
  while (prefix < Math.min(4, la, lb) && a[prefix] === b[prefix]) prefix++;
  return jaro + prefix * 0.1 * (1 - jaro);
}

/**
 * The consonants of a token, in order, without repeats: MOHAMMED, MUHAMMAD
 * and MOHAMED all become MHMD; HUSSEIN and HUSAYN become HSN. Transliteration
 * mostly disagrees about vowels and doubling, which this discards. Q and K
 * are one sound written two ways.
 */
export function skeleton(token: string): string {
  return token.replace(/Q/g, 'K').replace(/[AEIOUY]/g, '').replace(/(.)\1+/g, '$1');
}

/** Two tokens count as the same name part at this similarity or above. */
const TOKEN_THRESHOLD = 0.9;

function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  // Short tokens are initials and particles: fuzzy matching them would make
  // every "LI" a "LE".
  if (a.length < 4 || b.length < 4) return 0;
  const s = jaroWinkler(a, b);
  if (s >= TOKEN_THRESHOLD) return s;
  const ka = skeleton(a);
  return ka.length >= 3 && ka === skeleton(b) ? TOKEN_THRESHOLD : 0;
}

/**
 * How alike two names are, 0 to 1, independent of word order.
 *
 * Every token of the SHORTER name must find a partner in the longer one. For
 * a person, extra tokens in the longer name cost a little (a listed person's
 * full name often carries patronymics the applicant does not type) but do
 * not prevent a match; for a company they count in full. A single-token name matches only a single identical token: one
 * word is not enough to point at a person.
 */
export function nameSimilarity(a: string[], b: string[], kind: Kind = 'person'): number {
  if (!a.length || !b.length) return 0;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length === 1) return long.length === 1 && short[0] === long[0] ? 1 : 0;

  const used = new Set<number>();
  let sum = 0;
  for (const t of short) {
    let best = 0, bestAt = -1;
    long.forEach((u, i) => {
      if (used.has(i)) return;
      const s = tokenSimilarity(t, u);
      if (s > best) { best = s; bestAt = i; }
    });
    if (bestAt < 0) return 0;
    used.add(bestAt);
    sum += best;
  }
  // A company's name is mostly generic words -- a city, a trade, "trading".
  // Every word of BOTH names must be accounted for, or "Shenzhen
  // Electronics" is the same company as every Shenzhen electronics maker on
  // the list.
  if (kind === 'entity') return sum / long.length;
  const avg = sum / short.length;
  return 0.85 * avg + 0.15 * (short.length / long.length);
}
