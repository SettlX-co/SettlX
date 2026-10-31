import { DealRepository } from './deal.repository.js';
import { verifyChain } from './audit.js';
import { DealContext } from '@settlx/shared';

async function main() {
  const repo = new DealRepository();

  const ctx: DealContext = {
    buyerKycPassed: true, sellerKycPassed: true, sanctionsClear: true,
    partialRequired: false, escrowProvisioned: true, inspectionPassed: true,
    fullyFunded: true, docsConfirmed: true, multisigThresholdMet: true,
    sellerAccepted: true, escrowFunded: true, allMilestonesReleased: true,
  };

  // Create a deal — EU buyer (EURC) paying a US seller (USDC) → cross-currency
  const deal = await repo.create({
    reference: `DEAL-${Date.now()}`,
    buyerId: '00000000-0000-0000-0000-000000000001',
    sellerId: '00000000-0000-0000-0000-000000000002',
    fundingCurrency: 'EURC',
    payoutCurrency: 'USDC',
    totalAmount: '1000000.00',
    feeBps: 200,
    // The legacy lifecycle walked below (escrow, inspection, release) is how
    // secure deals run today; a public deal is not funded before parts B and C.
    privacy: 'SECURE',
    rail: 'CRYPTO',
    context: ctx,
  });
  console.log(`Created deal ${deal.reference} — state=${deal.state}, fxMode=${deal.fxMode}`);

  // Walk it through the full lifecycle
  const events = [
    'INVITE_PARTIES', 'KYC_CLEARED', 'PROVISION_ESCROW',
    'REQUEST_INSPECTION', 'INSPECTION_PASS', 'BALANCE_DEPOSIT',
    'CONDITIONS_MET', 'RELEASE_SUBMITTED',
  ] as const;

  for (const e of events) {
    const updated = await repo.apply(deal.id, e, 'demo-script');
    console.log(`  ${e} → ${updated.state}`);
  }

  // Pull the audit trail and verify the hash chain is intact
  const trail = await repo.getAudit(deal.id);
  const ok = verifyChain(trail.map(t => ({
    prevHash: t.prevHash, thisHash: t.thisHash, dealId: t.dealId!,
    actor: t.actor, eventType: t.eventType, payload: t.payload,
  })));
  console.log(`\nAudit events: ${trail.length}, chain intact: ${ok}`);

  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
