import { parse as parseMrz, type ParseResult } from 'mrz';
import countries from 'i18n-iso-countries';

/**
 * Reads the machine-readable zone of an identity document out of OCR text,
 * and compares what it says with what the applicant typed.
 *
 * ## Why the MRZ, and not the rest of the page
 *
 * The visual zone of a passport is laid out differently by every country,
 * in every script, and OCR reads it badly. The MRZ is the two or three lines
 * of `<<<` at the bottom: one fixed alphabet, one fixed layout per format
 * (ICAO 9303), and -- the part that matters -- CHECK DIGITS. The document
 * number, the birth date and the expiry date each carry one, and the whole
 * zone carries a composite. When they all agree, two things are true at once:
 * the OCR read the characters correctly, and the fields were issued together.
 * A number typed onto a forged page without recomputing the digits fails here.
 *
 * What check digits do NOT prove is that the document is genuine. Anyone can
 * compute them. This check finds mistakes and lazy forgeries and saves the
 * reviewer re-reading every field by eye; it does not replace the reviewer.
 *
 * ## OCR noise
 *
 * `mrz`'s autocorrect handles the classic confusions (O/0, I/1, B/8, S/5)
 * using the field types -- a digit field cannot hold an O. Line lengths are
 * repaired here: OCR routinely drops trailing filler `<`, so a line a few
 * characters short is padded back to its format's width before parsing.
 */

export type Agreement = 'match' | 'partial' | 'mismatch' | 'not_given' | 'not_on_document';

export interface MrzFindings {
  format: string;
  /**
   * Everything verified: check digits, and fields that must come from a
   * fixed list (state codes, sex, dates) hold values from that list.
   */
  valid: boolean;
  /** The check digits alone, after autocorrection. */
  checkDigitsValid: boolean;
  /** How many characters autocorrection changed. */
  corrections: number;
  documentCode: string | null;
  issuingState: string | null;
  nationality: string | null;
  documentNumber: string | null;
  /** YYMMDD, as printed. */
  birthDate: string | null;
  /** YYMMDD, as printed. */
  expirationDate: string | null;
  lastName: string | null;
  firstName: string | null;
  sex: string | null;
}

export interface Typed {
  legalName?: string | null;
  dateOfBirth?: string | null;
  documentNumber?: string | null;
  /** ISO 3166 alpha-2. */
  countryCode?: string | null;
  documentType?: string | null;
}

export interface MrzComparison {
  name: Agreement;
  dateOfBirth: Agreement;
  documentNumber: Agreement;
  country: Agreement;
  documentType: Agreement;
  expiry: 'valid' | 'expired' | 'unknown';
}

export type Verdict = 'consistent' | 'needs_attention' | 'unreadable';

// ---------------------------------------------------------------- finding it

const FORMATS: Array<{ lines: number; width: number }> = [
  { lines: 2, width: 44 }, // TD3: passports
  { lines: 3, width: 30 }, // TD1: ID cards
  { lines: 2, width: 36 }, // TD2, and the French national ID
];

/** Letters, digits and filler only; the usual OCR stand-ins for `<` mapped back. */
function cleanLine(line: string): string {
  return line.toUpperCase()
    .replace(/[«‹≤]/g, '<')
    .replace(/\s+/g, '')
    .replace(/[^A-Z0-9<]/g, '');
}

function fitTo(line: string, width: number): string {
  if (line.length === width) return line;
  if (line.length < width) return line + '<'.repeat(width - line.length);
  // Too long: shed trailing filler first, then cut. A stray character read at
  // the start is rarer than filler read twice at the end.
  const trimmed = line.replace(/<+$/, (m) => m.slice(0, Math.max(0, m.length - (line.length - width))));
  return trimmed.length > width ? trimmed.slice(0, width) : fitTo(trimmed, width);
}

function score(r: ParseResult): number {
  if (r.valid) return 10_000;
  return r.details.filter((d) => d.valid).length;
}

/**
 * The best MRZ reading in the text, or null when nothing in it parses as one.
 * A reading that is not fully valid is still returned when most of its
 * fields check out: the reviewer is better served by "document number check
 * digit failed" than by "no MRZ".
 */
export function findMrz(text: string): { result: ParseResult; lines: string[] } | null {
  const lines = text.split(/\r?\n/).map(cleanLine).filter((l) => l.length >= 20);
  let best: { result: ParseResult; lines: string[] } | null = null;

  for (const f of FORMATS) {
    for (let i = 0; i + f.lines <= lines.length; i++) {
      const window = lines.slice(i, i + f.lines);
      // Too long by a few is a stray character or two. Too short can be far
      // more: OCR drops long runs of trailing filler, so a short line is
      // allowed as long as it still shows filler to have lost.
      if (window.some((l) => l.length > f.width + 4 || l.length < f.width * 0.5)) continue;
      if (window.some((l) => l.length < f.width - 4 && !l.includes('<'))) continue;
      // An MRZ always has filler somewhere; a run of ordinary text does not.
      if (!window.some((l) => l.includes('<'))) continue;
      const fitted = window.map((l) => fitTo(l, f.width));
      let result: ParseResult;
      try {
        result = parseMrz(fitted, { autocorrect: true });
      } catch {
        continue;
      }
      if (!best || score(result) > score(best.result)) best = { result, lines: fitted };
    }
  }
  if (!best) return null;
  const checked = best.result.details.length;
  const ok = best.result.details.filter((d) => d.valid).length;
  return best.result.valid || ok >= checked * 0.6 ? best : null;
}

export function toFindings(result: ParseResult): MrzFindings {
  const f = result.fields;
  return {
    format: result.format,
    valid: result.valid,
    checkDigitsValid: result.details
      .filter((d) => d.field?.endsWith('CheckDigit'))
      .every((d) => d.valid),
    corrections: result.details.reduce((n, d) => n + (d.autocorrect?.length ?? 0), 0),
    documentCode: f.documentCode ?? null,
    issuingState: f.issuingState ?? null,
    nationality: f.nationality ?? null,
    documentNumber: result.documentNumber ?? f.documentNumber ?? null,
    birthDate: f.birthDate ?? null,
    expirationDate: f.expirationDate ?? null,
    lastName: f.lastName ?? null,
    firstName: f.firstName ?? null,
    sex: f.sex ?? null,
  };
}

// ---------------------------------------------------------------- comparing

/**
 * The forms a typed name can take in an MRZ. ICAO 9303 transliterates some
 * letters to two (Ü to UE, ß to SS), and plenty of issuers simply drop the
 * accent instead (Ü to U), so both are generated and either may match.
 */
function nameTokenVariants(name: string): Set<string> {
  const icao: Record<string, string> = {
    Ä: 'AE', Ö: 'OE', Ü: 'UE', ß: 'SS', Å: 'AA', Æ: 'AE', Ø: 'OE', Œ: 'OE', Þ: 'TH', Ĳ: 'IJ',
  };
  const upper = name.toUpperCase();
  const transliterated = upper.replace(/[ÄÖÜßÅÆØŒÞĲ]/g, (c) => icao[c] ?? c);
  const tokens = new Set<string>();
  for (const form of [upper, transliterated]) {
    const plain = form.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z]+/g, ' ');
    for (const t of plain.split(' ')) if (t) tokens.add(t);
  }
  return tokens;
}

function mrzTokens(s: string | null): string[] {
  return (s ?? '').toUpperCase().replace(/[^A-Z]+/g, ' ').split(' ').filter(Boolean);
}

export function compareName(typed: string | null | undefined, last: string | null, first: string | null): Agreement {
  if (!typed || !typed.trim()) return 'not_given';
  const surname = mrzTokens(last);
  const given = mrzTokens(first);
  if (surname.length === 0 && given.length === 0) return 'not_on_document';
  const typedTokens = nameTokenVariants(typed);
  // The name field is cut to fit its line, so the MRZ's final token may be a
  // prefix of the real name. Only that one token is allowed to be partial.
  const has = (t: string, isLastOfField: boolean) =>
    typedTokens.has(t) || (isLastOfField && t.length >= 3 && [...typedTokens].some((x) => x.startsWith(t)));
  const surnameOk = surname.length > 0 && surname.every((t, i) => has(t, i === surname.length - 1));
  const firstGivenOk = given.length > 0 && has(given[0], given.length === 1);
  if (surnameOk && (firstGivenOk || given.length === 0)) return 'match';
  if (surnameOk || firstGivenOk) return 'partial';
  return 'mismatch';
}

/** YYMMDD from what an applicant may have typed: ISO, or day-first with / . or -. */
export function typedDateToYymmdd(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s.trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1].slice(2) + m[2].padStart(2, '0') + m[3].padStart(2, '0');
  m = t.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (m) return m[3].slice(2) + m[2].padStart(2, '0') + m[1].padStart(2, '0');
  return null;
}

/**
 * ISO alpha-3 to alpha-2. Germany is the one issuer that writes `D` rather
 * than `DEU`; `mrz` hands that back as-is.
 */
function alpha3To2(code: string | null): string | null {
  if (!code) return null;
  const c = code.replace(/</g, '');
  if (c === 'D') return 'DE';
  return countries.alpha3ToAlpha2(c) ?? null;
}

function documentKind(code: string | null): 'passport' | 'national_id' | null {
  if (!code) return null;
  if (code.startsWith('P')) return 'passport';
  if (/^[IAC]/.test(code)) return 'national_id';
  return null;
}

/** MRZ YYMMDD expiry against a date. Expiry years are always taken as 20YY. */
export function expiryState(yymmdd: string | null, now: Date): 'valid' | 'expired' | 'unknown' {
  if (!yymmdd || !/^\d{6}$/.test(yymmdd)) return 'unknown';
  const expiry = Date.UTC(2000 + Number(yymmdd.slice(0, 2)), Number(yymmdd.slice(2, 4)) - 1, Number(yymmdd.slice(4, 6)), 23, 59, 59);
  return expiry < now.getTime() ? 'expired' : 'valid';
}

export function compare(m: MrzFindings, typed: Typed, now: Date): MrzComparison {
  const dob = typedDateToYymmdd(typed.dateOfBirth);
  const typedNumber = (typed.documentNumber ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const mrzNumber = (m.documentNumber ?? '').replace(/</g, '');
  const country = (typed.countryCode ?? '').toUpperCase();
  const onDoc = [alpha3To2(m.nationality), alpha3To2(m.issuingState)].filter(Boolean);
  const kind = documentKind(m.documentCode);

  return {
    name: compareName(typed.legalName, m.lastName, m.firstName),
    dateOfBirth: !typed.dateOfBirth ? 'not_given'
      : !m.birthDate ? 'not_on_document'
        : dob === m.birthDate ? 'match' : 'mismatch',
    documentNumber: !typedNumber ? 'not_given'
      : !mrzNumber ? 'not_on_document'
        : typedNumber === mrzNumber ? 'match' : 'mismatch',
    country: !country ? 'not_given'
      : onDoc.length === 0 ? 'not_on_document'
        : onDoc.includes(country) ? 'match' : 'mismatch',
    documentType: !typed.documentType ? 'not_given'
      : !kind ? 'not_on_document'
        : kind === typed.documentType ? 'match' : 'mismatch',
    expiry: expiryState(m.expirationDate, now),
  };
}

/**
 * `consistent` means every check the document can answer came back clean:
 * valid check digits, nothing the applicant typed contradicts it, and it has
 * not expired. Anything else is for a person to look at -- which is also
 * true of `consistent`; the verdict decides what the reviewer looks at
 * first, not whether they look.
 */
export function verdictOf(m: MrzFindings | null, c: MrzComparison | null): Verdict {
  if (!m || !c) return 'unreadable';
  const fields: Agreement[] = [c.name, c.dateOfBirth, c.documentNumber, c.country, c.documentType];
  if (!m.valid || c.expiry !== 'valid') return 'needs_attention';
  if (fields.some((a) => a === 'mismatch' || a === 'partial')) return 'needs_attention';
  if (c.name !== 'match' || c.dateOfBirth !== 'match') return 'needs_attention';
  return 'consistent';
}
