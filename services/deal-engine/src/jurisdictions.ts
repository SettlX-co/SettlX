/**
 * ISO-3166 alpha-2 country code -> governing-law label, for the "governing
 * law and jurisdiction" clause in generated contracts.
 *
 * NOT LEGAL ADVICE. This is a structural convenience: it lets a deal state
 * "the law of country X applies" in readable form. It does not replace legal
 * counsel, does not cover every jurisdiction's nuances (federal states with
 * sub-national contract law, regional blocs, etc.), and the platform must
 * keep surfacing that generated documents require review before reliance.
 *
 * Where a country has a well-known regional/uniform commercial law regime
 * that materially changes the correct reference (e.g. OHADA in West/Central
 * Africa), we name that regime instead of just the country — this is more
 * legally precise than "the law of <country>" alone.
 */

export interface JurisdictionInfo {
  name: { en: string; fr: string };
  lawLabel: { en: string; fr: string };
  /** Set when the reference needs a further, party-agreed specification
   * (e.g. a US contract needs a specific state) — surfaced as a caution note. */
  needsSpecification?: { en: string; fr: string };
}

// OHADA (Organisation pour l'Harmonisation en Afrique du Droit des Affaires):
// a uniform commercial-law treaty shared by its member states. For these
// countries, citing OHADA's Uniform Act on General Commercial Law is more
// precise than citing the national law alone.
const OHADA_MEMBERS = new Set([
  'SN', 'CI', 'ML', 'BF', 'NE', 'TG', 'BJ', 'GW', // UEMOA/WAEMU members
  'CM', 'GA', 'CF', 'TD', 'CG', 'GQ',             // CEMAC members
  'KM', 'CD', 'GN',
]);

const COUNTRIES: Record<string, JurisdictionInfo> = {
  FR: { name: { en: 'France', fr: 'France' }, lawLabel: { en: 'French law', fr: 'droit français' } },
  IN: { name: { en: 'India', fr: 'Inde' }, lawLabel: { en: 'Indian law', fr: 'droit indien' } },
  US: {
    name: { en: 'United States', fr: 'États-Unis' },
    lawLabel: { en: 'the law of the United States', fr: 'droit des États-Unis' },
    needsSpecification: {
      en: 'U.S. contract law is set at state level — the parties must specify which State\'s law applies.',
      fr: "le droit des contrats est fixé au niveau de chaque État fédéré — les parties doivent préciser l'État concerné.",
    },
  },
  GB: { name: { en: 'United Kingdom', fr: 'Royaume-Uni' }, lawLabel: { en: 'English law', fr: 'droit anglais' } },
  DE: { name: { en: 'Germany', fr: 'Allemagne' }, lawLabel: { en: 'German law', fr: 'droit allemand' } },
  ES: { name: { en: 'Spain', fr: 'Espagne' }, lawLabel: { en: 'Spanish law', fr: 'droit espagnol' } },
  IT: { name: { en: 'Italy', fr: 'Italie' }, lawLabel: { en: 'Italian law', fr: 'droit italien' } },
  NL: { name: { en: 'Netherlands', fr: 'Pays-Bas' }, lawLabel: { en: 'Dutch law', fr: 'droit néerlandais' } },
  BE: { name: { en: 'Belgium', fr: 'Belgique' }, lawLabel: { en: 'Belgian law', fr: 'droit belge' } },
  CH: { name: { en: 'Switzerland', fr: 'Suisse' }, lawLabel: { en: 'Swiss law', fr: 'droit suisse' } },
  CN: { name: { en: 'China', fr: 'Chine' }, lawLabel: { en: 'the law of the People\'s Republic of China', fr: 'droit de la République populaire de Chine' } },
  AE: {
    name: { en: 'United Arab Emirates', fr: 'Émirats arabes unis' },
    lawLabel: { en: 'UAE law', fr: 'droit des Émirats arabes unis' },
    needsSpecification: {
      en: 'the UAE has both onshore federal law and separate common-law free zones (e.g. DIFC, ADGM) — specify which regime applies.',
      fr: "les ÉAU disposent d'un droit fédéral et de zones franches de common law distinctes (DIFC, ADGM) — préciser le régime applicable.",
    },
  },
  SA: { name: { en: 'Saudi Arabia', fr: 'Arabie saoudite' }, lawLabel: { en: 'Saudi law', fr: 'droit saoudien' } },
  ZA: { name: { en: 'South Africa', fr: 'Afrique du Sud' }, lawLabel: { en: 'South African law', fr: 'droit sud-africain' } },
  NG: { name: { en: 'Nigeria', fr: 'Nigeria' }, lawLabel: { en: 'Nigerian law', fr: 'droit nigérian' } },
  MA: { name: { en: 'Morocco', fr: 'Maroc' }, lawLabel: { en: 'Moroccan law', fr: 'droit marocain' } },
  EG: { name: { en: 'Egypt', fr: 'Égypte' }, lawLabel: { en: 'Egyptian law', fr: 'droit égyptien' } },
  BR: { name: { en: 'Brazil', fr: 'Brésil' }, lawLabel: { en: 'Brazilian law', fr: 'droit brésilien' } },
  SG: { name: { en: 'Singapore', fr: 'Singapour' }, lawLabel: { en: 'Singapore law', fr: 'droit de Singapour' } },
  JP: { name: { en: 'Japan', fr: 'Japon' }, lawLabel: { en: 'Japanese law', fr: 'droit japonais' } },
  CA: {
    name: { en: 'Canada', fr: 'Canada' }, lawLabel: { en: 'Canadian law', fr: 'droit canadien' },
    needsSpecification: {
      en: 'contract law in Canada differs between Québec (civil law) and other provinces (common law) — specify which.',
      fr: 'le droit des contrats diffère entre le Québec (droit civil) et les autres provinces (common law) — à préciser.',
    },
  },
  AU: { name: { en: 'Australia', fr: 'Australie' }, lawLabel: { en: 'Australian law', fr: 'droit australien' } },
  // OHADA members (see set above) get their entry generated below.
  SN: { name: { en: 'Senegal', fr: 'Sénégal' }, lawLabel: { en: '', fr: '' } },
  CI: { name: { en: "Côte d'Ivoire", fr: "Côte d'Ivoire" }, lawLabel: { en: '', fr: '' } },
  ML: { name: { en: 'Mali', fr: 'Mali' }, lawLabel: { en: '', fr: '' } },
  BF: { name: { en: 'Burkina Faso', fr: 'Burkina Faso' }, lawLabel: { en: '', fr: '' } },
  CM: { name: { en: 'Cameroon', fr: 'Cameroun' }, lawLabel: { en: '', fr: '' } },
  GA: { name: { en: 'Gabon', fr: 'Gabon' }, lawLabel: { en: '', fr: '' } },
  CD: { name: { en: 'DR Congo', fr: 'RD Congo' }, lawLabel: { en: '', fr: '' } },
};

// Fill in the OHADA law label for member states now that OHADA_MEMBERS exists.
for (const code of OHADA_MEMBERS) {
  const c = COUNTRIES[code];
  if (!c) continue;
  c.lawLabel = {
    en: `OHADA uniform commercial law (${c.name.en})`,
    fr: `droit uniforme OHADA (${c.name.fr})`,
  };
}

export function countryName(iso2: string, lang: 'en' | 'fr'): string {
  return COUNTRIES[iso2]?.name[lang] ?? iso2;
}

export function governingLawLabel(iso2: string | null | undefined, lang: 'en' | 'fr'): string {
  if (!iso2) return lang === 'fr' ? 'non spécifié' : 'not specified';
  const c = COUNTRIES[iso2];
  if (!c) {
    return lang === 'fr' ? `droit du pays ${iso2}` : `the law of ${iso2}`;
  }
  return c.lawLabel[lang];
}

export function governingLawCaution(iso2: string | null | undefined, lang: 'en' | 'fr'): string | null {
  if (!iso2) return null;
  return COUNTRIES[iso2]?.needsSpecification?.[lang] ?? null;
}

export function isKnownCountry(iso2: string): boolean {
  return iso2 in COUNTRIES;
}

export const COMMON_TRADE_COUNTRIES = Object.keys(COUNTRIES).sort();
