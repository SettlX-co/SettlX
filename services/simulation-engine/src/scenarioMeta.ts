// Single source of truth for the fields a test scenario can be parameterized
// with, so the HTTP API and the dashboard's "test creator" form never drift
// from what deal-engine's createDealSchema actually accepts (see
// services/deal-engine/src/server.ts).

export const SCENARIOS = [
  // --- Modern flow: milestones, submit/accept, finalise 2-of-3. This is the
  // path the real frontend (apps/web) actually drives — prioritize these.
  { key: 'milestone-happy-path', label: 'Milestone Happy Path', description: 'Real production flow: 2 milestones, seller accepts, finalise 2-of-3, CRYPTO auto-funds, one milestone released by direct seller claim, the other through a full inspector mission (assign, accept, photo, checklist) — deal COMPLETED, buffer swept back.' },
  { key: 'milestone-dispute', label: 'Milestone Dispute', description: 'Seller claims a milestone, the buyer disputes it (reason recorded), an operator resolves by releasing anyway — exercises the DISPUTED milestone state.' },
  { key: 'seller-rejects-deal', label: 'Seller Rejects Deal', description: 'Buyer proposes a deal; the seller rejects it outright. A real negative path — the deal falls back to DRAFT, nothing on-chain ever happens.' },
  { key: 'fiat-funding', label: 'Fiat Funding', description: 'rail=FIAT: finalise leaves the deal AWAITING_FUNDING, the buyer files a bank-transfer request, an operator confirms it, which activates the escrow exactly like the crypto path. Not runnable until platform modes part C: a fiat deal needs public parties with fiat rails and verified bank accounts, and the server refuses to fund a public deal until then (the seeded secure users are refused at creation, RAIL_NOT_ALLOWED_SECURE).' },
  { key: 'bilateral-amendment', label: 'Bilateral Amendment', description: 'Once ACTIVE, the seller proposes a contract amendment and the buyer accepts it — the off-chain paper-trail path, no escrow/state-machine impact.' },
  // --- Legacy single-shot flow: kept for coverage since the routes are still
  // live, but the real UI only exposes them in a collapsed "advanced" panel.
  { key: 'perfect-global-trade', label: 'Perfect Global Trade (legacy)', description: 'Legacy single-shot lifecycle: compliance, escrow, inspection, conditions, 2-of-3 release.' },
  { key: 'disputed-trade', label: 'Disputed Trade (legacy)', description: 'Legacy single-shot lifecycle: escrow is funded (goods received), then the buyer disputes and a 2-of-3 arbitrated refund is executed.' },
  { key: 'compliance-block', label: 'Compliance Block', description: 'Illustrative only — deal-engine has no sanctions-failure injection point yet, so this stops short of any real API call.' },
] as const;

export const CURRENCIES = ['USDC', 'EURC'] as const;

export const PRODUCT_TYPES = ['AGRI', 'METALS', 'MACHINERY', 'TEXTILE', 'CHEMICALS', 'ENERGY', 'OTHER'] as const;

export const INCOTERMS = ['EXW', 'FCA', 'FAS', 'FOB', 'CFR', 'CIF', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP'] as const;

export const DELAY_PROFILES = [
  { key: 'fast', label: 'Fast (seconds)', description: 'Every wait is a few seconds — for interactive dashboard runs.' },
  { key: 'realistic-hours', label: 'Realistic (hours)', description: 'Each step waits real hours in the background (e.g. seller review ~4h, transit ~12h). The dashboard reflects progress as it happens.' },
  { key: 'realistic-days', label: 'Realistic (days)', description: 'Each step waits real days in the background (e.g. transit ~7 days). Survives a service restart — resumes exactly where it left off.' },
] as const;

export interface ScenarioParams {
  buyerCountry?: string;
  sellerCountry?: string;
  amount?: string;
  fundingCurrency?: typeof CURRENCIES[number];
  payoutCurrency?: typeof CURRENCIES[number];
  feeBps?: number;
  productType?: typeof PRODUCT_TYPES[number];
  incoterm?: typeof INCOTERMS[number];
  destinationPort?: string;
}
