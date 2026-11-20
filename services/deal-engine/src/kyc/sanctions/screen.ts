import { nameSimilarity, skeleton, tokens, type Kind } from './names';
import type { SanctionEntry, SourceId } from './sources';

/**
 * Screens a name against the loaded lists.
 *
 * ## What counts as a potential match
 *
 * A listed name scoring HIT_THRESHOLD or more against the applicant's name,
 * of the same kind (a person against people, a company against entities).
 * Birth year and nationality never create a match; they only weaken or
 * strengthen one:
 *
 *   - a listed birth year more than a year away from the applicant's, both
 *     known, DISCOUNTS the match: it is still shown, marked, and does not by
 *     itself put the application under review. Name-alike false positives
 *     are the norm in screening, and birth year is what separates most of them.
 *   - matching birth year or nationality is shown as such, for the reviewer.
 *
 * The output is evidence for a person, never a decision. Every discounted
 * match is still listed, so a reviewer can disagree with the discount.
 */

export const HIT_THRESHOLD = 0.9;
const MAX_HITS = 20;

export interface Subject {
  kind: Kind;
  name: string;
  /** Known birth year, for a person. */
  birthYear?: number | null;
  /** ISO alpha-2. */
  nationality?: string | null;
}

export interface Hit {
  /** A sanctions list, or 'PEP' for the politically exposed persons screen (kyc/pep/). */
  source: SourceId | 'PEP';
  ref: string;
  /** The listed name that matched. */
  listedName: string;
  /** The applicant name it matched, as screened. */
  screenedName: string;
  score: number;
  programme: string;
  birthYear: 'match' | 'differs' | 'unknown';
  nationality: 'match' | 'differs' | 'unknown';
  discounted: boolean;
}

interface Indexed {
  entry: SanctionEntry;
  name: string;
  tokens: string[];
}

export class SanctionsIndex {
  private readonly names: Indexed[] = [];
  /**
   * Token, 4-letter prefix and consonant skeleton of every long token, to the
   * names holding it. Prefix finds spelling slips; skeleton finds
   * transliterations that differ from the first vowel on.
   */
  private readonly byKey = new Map<string, number[]>();
  readonly entries: number;

  constructor(entries: SanctionEntry[]) {
    this.entries = entries.length;
    for (const entry of entries) {
      if (entry.kind === 'other') continue; // ships and aircraft: not a party to a trade escrow
      for (const name of entry.names) {
        const t = tokens(name, entry.kind);
        if (!t.length) continue;
        const at = this.names.push({ entry, name, tokens: t }) - 1;
        for (const k of keysFor(t)) {
          let list = this.byKey.get(k);
          if (!list) this.byKey.set(k, (list = []));
          list.push(at);
        }
      }
    }
  }

  screen(subject: Subject): Hit[] {
    const mine = tokens(subject.name, subject.kind);
    if (!mine.length) return [];
    const candidates = new Set<number>();
    for (const k of keysFor(mine)) for (const i of this.byKey.get(k) ?? []) candidates.add(i);

    const best = new Map<string, Hit>();
    for (const i of candidates) {
      const n = this.names[i];
      if (n.entry.kind !== subject.kind) continue;
      const score = nameSimilarity(mine, n.tokens, subject.kind);
      if (score < HIT_THRESHOLD) continue;

      const birthYear: Hit['birthYear'] = !subject.birthYear || !n.entry.birthYears.length ? 'unknown'
        : n.entry.birthYears.some((y) => Math.abs(y - subject.birthYear!) <= 1) ? 'match' : 'differs';
      const nationality: Hit['nationality'] = !subject.nationality || !n.entry.nationalities.length ? 'unknown'
        : n.entry.nationalities.includes(subject.nationality) ? 'match' : 'differs';
      const hit: Hit = {
        source: n.entry.source, ref: n.entry.ref, listedName: n.name, screenedName: subject.name,
        score: Math.round(score * 1000) / 1000, programme: n.entry.programme,
        birthYear, nationality, discounted: birthYear === 'differs',
      };
      // One hit per listed entry: its best-matching name.
      const prev = best.get(n.entry.ref);
      if (!prev || hit.score > prev.score) best.set(n.entry.ref, hit);
    }
    return [...best.values()]
      .sort((a, b) => Number(a.discounted) - Number(b.discounted) || b.score - a.score)
      .slice(0, MAX_HITS);
  }
}

/** The lookup keys of a name's tokens: exact, 4-letter prefix, consonant skeleton. */
export function keysFor(t: string[]): string[] {
  const keys: string[] = [];
  for (const x of t) {
    keys.push('=' + x);
    if (x.length >= 4) {
      keys.push('^' + x.slice(0, 4));
      const k = skeleton(x);
      if (k.length >= 3) keys.push('~' + k);
    }
  }
  return keys;
}
