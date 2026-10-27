import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = 'claude-sonnet-5';

// Static knowledge the assistant needs about the product — identical on every
// request, so it's marked for prompt caching (this is the one place caching
// actually pays off here: high expected volume, byte-identical prefix).
const SYSTEM_PROMPT = `Tu es l'assistant intégré à SettlX, une plateforme d'escrow non-custodial pour le
commerce international, réglée sur le réseau Stellar (Soroban).

Fonctionnement de la plateforme :
- Un "deal" traverse les états : DRAFT (brouillon) -> PROPOSED (soumis au vendeur) -> ACCEPTED
  (accepté par le vendeur) -> ACTIVE (fonds déposés en séquestre) -> COMPLETED (jalons validés,
  fonds libérés). États annexes : CANCELLED, DISPUTED (litige), REFUNDED (remboursé).
- Un deal est découpé en "jalons" (milestones), chacun avec un pourcentage du montant total (doit
  totaliser 100%). Chaque jalon est libéré séparément après validation (ex: par une mission
  d'inspection physique).
- Rôles : BUYER (acheteur, crée le deal), SELLER (vendeur, accepte les conditions), INSPECTOR
  (contrôleur, valide les jalons via une inspection physique), OPERATOR (SettlX approuve les libérations ; Banque Delubac est dépositaire des fonds fiat et n'approuve rien, supervise
  et arbitre les litiges).
- Financement/paiement : crypto (dépôt/retrait automatique en USDC/EURC via wallet Stellar) ou fiat
  (virement bancaire suivi manuellement par l'opérateur).
- Le mode "Lettre de Crédit" (LC) génère un document de crédit documentaire formel pour le deal.
- Le droit applicable par défaut est celui du pays du vendeur (règle standard de droit international
  privé), sauf si l'acheteur le précise autrement à la création.
- Un dépôt tampon de 10% (buffer) est prélevé à l'activation et remboursé automatiquement à la
  clôture du deal.

Réponds toujours dans la langue de l'utilisateur, de façon concise et concrète. Tu es uniquement
consultatif : tu ne peux ni créer, ni modifier, ni valider aucune transaction toi-même — tu expliques
et tu suggères, l'utilisateur agit toujours lui-même dans l'interface.`;

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export async function chatWithAssistant(
  messages: ChatMessage[],
  userContext: { role: string; party?: string },
): Promise<string> {
  const roleNote = userContext.party
    ? `L'utilisateur actuel est connecté en tant que ${userContext.party} (rôle ${userContext.role}).`
    : `L'utilisateur actuel est un opérateur SettlX (rôle ${userContext.role}).`;

  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 1024,
    system: [
      { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: roleNote },
    ],
    messages: messages.map((m) => ({ role: m.role, content: m.content })),
  });

  const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
  return textBlock?.text ?? '';
}

const AUTOFILL_SCHEMA = {
  type: 'object' as const,
  properties: {
    assetDescription: { type: 'string' },
    totalAmount: { type: 'string', description: 'Decimal string, e.g. "5000.00"' },
    fundingCurrency: { type: 'string', enum: ['USDC', 'EURC'] },
    payoutCurrency: { type: 'string', enum: ['USDC', 'EURC'] },
    fundingMethod: { type: 'string', enum: ['CRYPTO', 'FIAT'] },
    payoutMethod: { type: 'string', enum: ['CRYPTO', 'FIAT'] },
    timelockWindowSecs: { type: 'integer', enum: [1209600, 2592000, 5184000, 7776000, 10368000, 15552000], description: '14/30/60/90/120/180 days in seconds' },
    productType: { type: 'string', enum: ['AGRI', 'METALS', 'MACHINERY', 'TEXTILE', 'CHEMICALS', 'ENERGY', 'OTHER'] },
    destinationPort: { type: 'string', description: '5-letter UN/LOCODE, e.g. SNDKR' },
    lcMode: { type: 'boolean' },
    buyerCountry: { type: 'string', description: 'ISO country code, e.g. FR, empty string if unknown' },
    governingLawCountry: { type: 'string', description: 'ISO country code override, empty string to leave the default (seller\'s country)' },
    incoterm: { type: 'string', enum: ['', 'EXW', 'FCA', 'FAS', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP'] },
    milestones: {
      type: 'array',
      items: {
        type: 'object',
        properties: { title: { type: 'string' }, pct: { type: 'integer' } },
        required: ['title', 'pct'],
        additionalProperties: false,
      },
      description: 'Milestone percentages must sum to 100',
    },
  },
  required: [
    'assetDescription', 'totalAmount', 'fundingCurrency', 'payoutCurrency', 'fundingMethod',
    'payoutMethod', 'timelockWindowSecs', 'productType', 'destinationPort', 'lcMode',
    'buyerCountry', 'governingLawCountry', 'incoterm', 'milestones',
  ],
  additionalProperties: false,
};

export interface AutofillResult {
  assetDescription: string;
  totalAmount: string;
  fundingCurrency: 'USDC' | 'EURC';
  payoutCurrency: 'USDC' | 'EURC';
  fundingMethod: 'CRYPTO' | 'FIAT';
  payoutMethod: 'CRYPTO' | 'FIAT';
  timelockWindowSecs: number;
  productType: string;
  destinationPort: string;
  lcMode: boolean;
  buyerCountry: string;
  governingLawCountry: string;
  incoterm: string;
  milestones: Array<{ title: string; pct: number }>;
}

// Deliberately does NOT return sellerId — the counterparty is a real account
// the buyer must pick themselves, never something an LLM infers.
export async function autofillDealForm(description: string): Promise<AutofillResult> {
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 1024,
    system: [
      {
        type: 'text',
        text: `${SYSTEM_PROMPT}\n\nOn te donne une description en langage naturel d'une transaction commerciale. Renvoie les champs du formulaire de création de deal qui en découlent. Laisse une chaîne vide ("") pour tout champ que la description ne permet pas de déduire avec confiance — ne devine pas.`,
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [{ role: 'user', content: description }],
    output_config: { format: { type: 'json_schema', schema: AUTOFILL_SCHEMA } },
  });

  const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
  if (!textBlock) throw new Error('assistant returned no output');
  return JSON.parse(textBlock.text);
}
