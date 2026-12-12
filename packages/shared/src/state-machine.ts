import { IllegalTransitionError } from './errors';

export type DealState =
  | 'DRAFT' | 'PROPOSED' | 'ACCEPTED' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED'
  | 'KYC_PENDING' | 'AGREED' | 'ESCROW_READY' | 'PARTIAL_FUNDED'
  | 'INSPECTION_PENDING' | 'INSPECTION_PASSED' | 'FULLY_FUNDED'
  | 'RELEASE_PENDING' | 'RELEASED' | 'DISPUTED' | 'REFUNDED';

export type DealEvent =
  | 'SUBMIT_PROPOSAL' | 'SELLER_ACCEPT' | 'SELLER_REJECT' | 'CANCEL'
  | 'FINALISE' | 'COMPLETE'
  | 'INVITE_PARTIES' | 'KYC_CLEARED' | 'PROVISION_ESCROW' | 'PARTIAL_DEPOSIT'
  | 'REQUEST_INSPECTION' | 'INSPECTION_PASS' | 'INSPECTION_FAIL' | 'BALANCE_DEPOSIT'
  | 'CONDITIONS_MET' | 'RELEASE_SUBMITTED' | 'RAISE_DISPUTE' | 'ARBITRATE_REFUND'
  | 'ARBITRATE_RELEASE' | 'TIMELOCK_REFUND';

export interface DealContext {
  buyerKycPassed: boolean;
  sellerKycPassed: boolean;
  sanctionsClear: boolean;
  partialRequired: boolean;
  escrowProvisioned: boolean;
  inspectionPassed: boolean;
  fullyFunded: boolean;
  docsConfirmed: boolean;
  multisigThresholdMet: boolean;
  sellerAccepted: boolean;
  escrowFunded: boolean;
  allMilestonesReleased: boolean;
  /** Hybrid (ML-DSA-65) or legacy, decided once per SecureX deal: services/deal-engine/src/securex/pq-deal.ts. */
  securexPq?: { scheme: 2 } | null;
}

type Guard = (ctx: DealContext) => boolean;

interface Transition {
  from: DealState;
  event: DealEvent;
  to: DealState;
  guard?: Guard;
}

const TRANSITIONS: Transition[] = [
  { from: 'DRAFT', event: 'INVITE_PARTIES', to: 'KYC_PENDING' },
  { from: 'KYC_PENDING', event: 'KYC_CLEARED', to: 'AGREED',
    guard: c => c.buyerKycPassed && c.sellerKycPassed && c.sanctionsClear },
  { from: 'AGREED', event: 'PROVISION_ESCROW', to: 'ESCROW_READY',
    guard: c => c.escrowProvisioned },
  { from: 'ESCROW_READY', event: 'PARTIAL_DEPOSIT', to: 'PARTIAL_FUNDED',
    guard: c => c.partialRequired },
  { from: 'ESCROW_READY', event: 'REQUEST_INSPECTION', to: 'INSPECTION_PENDING',
    guard: c => !c.partialRequired },
  { from: 'PARTIAL_FUNDED', event: 'REQUEST_INSPECTION', to: 'INSPECTION_PENDING' },
  { from: 'INSPECTION_PENDING', event: 'INSPECTION_PASS', to: 'INSPECTION_PASSED',
    guard: c => c.inspectionPassed },
  { from: 'INSPECTION_PENDING', event: 'INSPECTION_FAIL', to: 'DISPUTED' },
  { from: 'INSPECTION_PASSED', event: 'BALANCE_DEPOSIT', to: 'FULLY_FUNDED',
    guard: c => c.fullyFunded },
  { from: 'FULLY_FUNDED', event: 'CONDITIONS_MET', to: 'RELEASE_PENDING',
    guard: c => c.docsConfirmed && c.fullyFunded },
  { from: 'RELEASE_PENDING', event: 'RELEASE_SUBMITTED', to: 'RELEASED',
    guard: c => c.multisigThresholdMet },
  { from: 'PARTIAL_FUNDED', event: 'RAISE_DISPUTE', to: 'DISPUTED' },
  { from: 'INSPECTION_PENDING', event: 'RAISE_DISPUTE', to: 'DISPUTED' },
  { from: 'FULLY_FUNDED', event: 'RAISE_DISPUTE', to: 'DISPUTED' },
  { from: 'DISPUTED', event: 'ARBITRATE_REFUND', to: 'REFUNDED',
    guard: c => c.multisigThresholdMet },
  { from: 'DISPUTED', event: 'ARBITRATE_RELEASE', to: 'RELEASED',
    guard: c => c.multisigThresholdMet },
  { from: 'ESCROW_READY', event: 'TIMELOCK_REFUND', to: 'REFUNDED' },
  { from: 'FULLY_FUNDED', event: 'TIMELOCK_REFUND', to: 'REFUNDED' },
  { from: 'RELEASE_PENDING', event: 'TIMELOCK_REFUND', to: 'REFUNDED' },
  { from: 'INSPECTION_PENDING', event: 'TIMELOCK_REFUND', to: 'REFUNDED' },
  { from: 'INSPECTION_PASSED', event: 'TIMELOCK_REFUND', to: 'REFUNDED' },
  { from: 'DRAFT',    event: 'SUBMIT_PROPOSAL', to: 'PROPOSED' },
  { from: 'PROPOSED', event: 'SELLER_ACCEPT',   to: 'ACCEPTED', guard: c => c.sellerAccepted },
  { from: 'PROPOSED', event: 'SELLER_REJECT',   to: 'DRAFT' },
  { from: 'PROPOSED', event: 'CANCEL',          to: 'CANCELLED' },
  { from: 'DRAFT',    event: 'CANCEL',          to: 'CANCELLED' },
  // Cancelled before funding: the buyer (or SettlX) calls the deal off while
  // its escrow holds nothing yet. Once it is funded, only a refund ends it.
  { from: 'ACCEPTED', event: 'CANCEL',          to: 'CANCELLED', guard: c => !c.escrowFunded },
  { from: 'ACCEPTED', event: 'FINALISE',        to: 'ACTIVE',
    guard: c => c.multisigThresholdMet && c.escrowProvisioned && c.escrowFunded },
  { from: 'ACTIVE',   event: 'COMPLETE',        to: 'COMPLETED',
    guard: c => c.allMilestonesReleased },
  { from: 'ACTIVE',   event: 'RAISE_DISPUTE',   to: 'DISPUTED' },
];

const TERMINAL: DealState[] = ['RELEASED', 'REFUNDED', 'CANCELLED'];

export function transition(current: DealState, event: DealEvent, ctx: DealContext): DealState {
  if (TERMINAL.includes(current)) {
    throw new IllegalTransitionError(`Deal is terminal (${current}); no transitions allowed.`);
  }
  const t = TRANSITIONS.find(t => t.from === current && t.event === event);
  if (!t) {
    throw new IllegalTransitionError(`No transition for event ${event} from state ${current}.`);
  }
  if (t.guard && !t.guard(ctx)) {
    throw new IllegalTransitionError(`Guard failed for ${event} from ${current}.`);
  }
  return t.to;
}

export function canTransition(current: DealState, event: DealEvent, ctx: DealContext): boolean {
  try { transition(current, event, ctx); return true; }
  catch { return false; }
}
