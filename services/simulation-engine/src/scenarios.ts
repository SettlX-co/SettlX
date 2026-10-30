import type { ScenarioParams } from './scenarioMeta.js';
import type { DelayKey } from './delayProfiles.js';
import {
  DealEngineSession, loginBuyer, loginSeller, loginSettlxOp, loginDelubacOp, loginInspectorById,
  evenSplitMilestones, STUB_PHOTO_PNG,
} from './apiClient.js';

export interface StepEnv {
  apiUrl: string;
  ctx: Record<string, any>;
  params: ScenarioParams;
  buyerCountry: string;
  amount: string;
  log: (msg: string) => void;
}

export interface Step {
  /** Shown as the simulation's `state` while this step is due/running. */
  name: string;
  /** Real-world delay to wait after the PREVIOUS step before running this one. */
  delayBefore?: DelayKey;
  run: (env: StepEnv) => Promise<Record<string, any> | void>;
}

function fundingLine(env: StepEnv): { fundingCurrency: string; payoutCurrency: string } {
  return {
    fundingCurrency: env.params.fundingCurrency ?? 'EURC',
    payoutCurrency: env.params.payoutCurrency ?? 'USDC',
  };
}

async function createDealStep(env: StepEnv, milestones: ReturnType<typeof evenSplitMilestones>, rail: 'CRYPTO' | 'FIAT') {
  const { fundingCurrency, payoutCurrency } = fundingLine(env);
  const buyer = await loginBuyer(env.apiUrl);
  const seller = await loginSeller(env.apiUrl);
  env.log(`Creating deal on deal-engine API for ${env.amount} ${fundingCurrency} (${rail} rail)...`);
  const deal = await buyer.call('POST', '/v1/deals', {
    sellerId: seller.userId,
    fundingCurrency, payoutCurrency,
    totalAmount: String(env.amount),
    feeBps: env.params.feeBps ?? 200,
    buyerCountry: env.buyerCountry,
    ...complianceFields(env),
    // The deal's one rail (platform modes): money in and out on it. The
    // seeded buyer and seller are secure, so a secure CRYPTO deal needs
    // nothing more; FIAT is refused for them (see the fiat-funding scenario).
    rail,
    ...(env.params.productType ? { productType: env.params.productType } : {}),
    ...(env.params.incoterm ? { incoterm: env.params.incoterm } : {}),
    ...(env.params.destinationPort ? { destinationPort: env.params.destinationPort } : {}),
  });
  env.log(`Deal created with Engine ID: ${deal.id}`);
  await buyer.call('PUT', `/v1/deals/${deal.id}/milestones`, { milestones });
  env.log(`${milestones.length} milestone(s) added: ${milestones.map(m => `${m.title} (${m.pct}%)`).join(', ')}`);
  await buyer.call('POST', `/v1/deals/${deal.id}/terms`, { timelockWindowSecs: 14 * 24 * 3600 });
  return { dealId: deal.id, sellerId: seller.userId };
}

async function submitStep(env: StepEnv) {
  const buyer = await loginBuyer(env.apiUrl);
  await buyer.call('POST', `/v1/deals/${env.ctx.dealId}/submit`);
  env.log(`Buyer submitted the deal for seller review.`);
}

async function sellerAcceptStep(env: StepEnv) {
  const seller = await loginSeller(env.apiUrl);
  await seller.call('POST', `/v1/deals/${env.ctx.dealId}/accept`);
  env.log(`Seller accepted the deal.`);
}

async function finaliseStep(env: StepEnv) {
  const settlxOp = await loginSettlxOp(env.apiUrl);
  const delubacOp = await loginDelubacOp(env.apiUrl);
  env.log(`Finalising: SettlX proposes, Delubac co-signs (2-of-3)...`);
  await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/finalise/propose`);
  const res = await delubacOp.call('POST', `/v1/deals/${env.ctx.dealId}/finalise/cosign`);
  if (res.status === 'AWAITING_FUNDING') {
    env.log(`Escrow provisioned, awaiting fiat funding (amount due: ${res.amountDue}).`);
  } else {
    env.log(`Escrow provisioned and funded — deal is ACTIVE.${res.controllerId ? ` Inspector auto-assigned: ${res.controllerId}` : ''}`);
  }
  return { controllerId: res.controllerId, amountDue: res.amountDue };
}

function claimStep(seq: number): Step['run'] {
  return async (env) => {
    const seller = await loginSeller(env.apiUrl);
    await seller.call('POST', `/v1/deals/${env.ctx.dealId}/milestones/${seq}/claim`);
    env.log(`Seller claimed milestone ${seq}.`);
  };
}

function acceptMilestoneStep(seq: number): Step['run'] {
  return async (env) => {
    const buyer = await loginBuyer(env.apiUrl);
    await buyer.call('POST', `/v1/deals/${env.ctx.dealId}/milestones/${seq}/accept`);
    env.log(`Buyer accepted milestone ${seq}.`);
  };
}

function releaseMilestoneStep(seq: number): Step['run'] {
  return async (env) => {
    const settlxOp = await loginSettlxOp(env.apiUrl);
    const delubacOp = await loginDelubacOp(env.apiUrl);
    await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/milestones/${seq}/release/propose`, {
      rationale: `Automated simulation: milestone ${seq} conditions met.`,
    });
    const res = await delubacOp.call('POST', `/v1/deals/${env.ctx.dealId}/milestones/${seq}/release/cosign`, {
      rationale: `Automated simulation: co-signing release for milestone ${seq}.`,
    });
    env.log(`Milestone ${seq} released. State: ${res.state ?? res.status}.`);
  };
}

// ===========================================================================
// milestone-happy-path
// ===========================================================================

function milestoneHappyPathSteps(): Step[] {
  const milestones = evenSplitMilestones(2);
  return [
    { name: 'CREATING_DEAL', run: (env) => createDealStep(env, milestones, 'CRYPTO') },
    { name: 'PROPOSED', run: submitStep },
    { name: 'SELLER_REVIEW', delayBefore: 'sellerReview', run: sellerAcceptStep },
    { name: 'FINALISING', delayBefore: 'operatorAction', run: finaliseStep },
    { name: 'MILESTONE_1_CLAIM', delayBefore: 'transit', run: claimStep(1) },
    { name: 'MILESTONE_1_ACCEPT', delayBefore: 'buyerReview', run: acceptMilestoneStep(1) },
    { name: 'MILESTONE_1_RELEASE', delayBefore: 'operatorAction', run: releaseMilestoneStep(1) },
    {
      name: 'MISSION_LOOKUP', delayBefore: 'transit',
      run: async (env) => {
        const buyer = await loginBuyer(env.apiUrl);
        const missions = await buyer.call('GET', `/v1/deals/${env.ctx.dealId}/missions`);
        const mission = (missions as any[]).find(m => m.milestone?.seq === 2);
        if (!mission) throw new Error('no mission found for milestone 2 (was an inspector auto-assigned at finalise?)');
        env.log(`Field controller mission assigned (${mission.controllerName ?? env.ctx.controllerId}).`);
        return { missionId: mission.id };
      },
    },
    {
      name: 'INSPECTOR_ACCEPT', delayBefore: 'inspectorAccept',
      run: async (env) => {
        const inspector = await loginInspectorById(env.apiUrl, env.ctx.controllerId);
        await inspector.call('POST', `/v1/missions/${env.ctx.missionId}/accept`);
        env.log(`Inspector accepted the mission.`);
      },
    },
    {
      name: 'INSPECTOR_REPORT', delayBefore: 'inspectorReport',
      run: async (env) => {
        const inspector = await loginInspectorById(env.apiUrl, env.ctx.controllerId);
        await inspector.callMultipart(`/v1/missions/${env.ctx.missionId}/photos`, { lat: '14.6928', lng: '-17.4467' }, {
          filename: 'inspection.png', content: STUB_PHOTO_PNG, contentType: 'image/png',
        });
        env.log(`Inspector uploaded a control photo.`);
        await inspector.call('POST', `/v1/missions/${env.ctx.missionId}/submit`, {
          lcVerified: true, deliveryNoteVerified: true, contentsMatch: true,
          notes: 'Cargo matches the purchase order. No discrepancies found.',
          buyerRating: 5, sellerRating: 5,
        });
        env.log(`Inspector submitted the control report — milestone 2 claimed, controller paid from the buffer.`);
      },
    },
    { name: 'MILESTONE_2_ACCEPT', delayBefore: 'buyerReview', run: acceptMilestoneStep(2) },
    {
      name: 'MILESTONE_2_RELEASE', delayBefore: 'operatorAction',
      run: async (env) => {
        await releaseMilestoneStep(2)(env);
        env.log(`All milestones released — deal COMPLETED, unused buffer swept back to the buyer.`);
      },
    },
  ];
}

// ===========================================================================
// milestone-dispute
// ===========================================================================

function milestoneDisputeSteps(): Step[] {
  const milestones = evenSplitMilestones(1);
  return [
    { name: 'CREATING_DEAL', run: (env) => createDealStep(env, milestones, 'CRYPTO') },
    { name: 'PROPOSED', run: submitStep },
    { name: 'SELLER_REVIEW', delayBefore: 'sellerReview', run: sellerAcceptStep },
    { name: 'FINALISING', delayBefore: 'operatorAction', run: finaliseStep },
    { name: 'MILESTONE_CLAIM', delayBefore: 'transit', run: claimStep(1) },
    {
      name: 'DISPUTED', delayBefore: 'buyerReview',
      run: async (env) => {
        const buyer = await loginBuyer(env.apiUrl);
        await buyer.call('POST', `/v1/deals/${env.ctx.dealId}/milestones/1/dispute`, {
          reason: 'Delivered quantity is short by 12% versus the purchase order.',
        });
        env.log(`Buyer disputed the milestone: quantity shortfall.`);
      },
    },
    {
      name: 'DISPUTE_RESOLUTION', delayBefore: 'operatorAction',
      run: async (env) => {
        env.log(`Operator resolves the dispute in the seller's favor and proceeds to release (no per-milestone refund path exists today — only a deal-level one).`);
        await releaseMilestoneStep(1)(env);
        env.log(`Deal COMPLETED despite the dispute.`);
        return { __final: 'COMPLETED (WAS DISPUTED)' };
      },
    },
  ];
}

// ===========================================================================
// seller-rejects-deal
// ===========================================================================

function sellerRejectsDealSteps(): Step[] {
  const milestones = evenSplitMilestones(1);
  return [
    { name: 'CREATING_DEAL', run: (env) => createDealStep(env, milestones, 'CRYPTO') },
    { name: 'PROPOSED', run: submitStep },
    {
      name: 'REJECTED', delayBefore: 'sellerReview',
      run: async (env) => {
        const seller = await loginSeller(env.apiUrl);
        await seller.call('POST', `/v1/deals/${env.ctx.dealId}/reject`);
        env.log(`Seller rejected the deal. It falls back to DRAFT — no escrow, no on-chain activity, nothing to release or refund.`);
        return { __final: 'COMPLETED (REJECTED)' };
      },
    },
  ];
}

// ===========================================================================
// fiat-funding
// ===========================================================================

function fiatFundingSteps(): Step[] {
  const milestones = evenSplitMilestones(1);
  return [
    { name: 'CREATING_DEAL', run: (env) => createDealStep(env, milestones, 'FIAT') },
    { name: 'PROPOSED', run: submitStep },
    { name: 'SELLER_REVIEW', delayBefore: 'sellerReview', run: sellerAcceptStep },
    { name: 'FINALISING', delayBefore: 'operatorAction', run: finaliseStep },
    {
      name: 'BANK_TRANSFER_REQUEST',
      run: async (env) => {
        const buyer = await loginBuyer(env.apiUrl);
        const transfer = await buyer.call('POST', '/v1/transfers/bank/request', {
          amount: env.ctx.amountDue ?? env.amount,
          currency: env.params.fundingCurrency ?? 'EURC',
          dealId: env.ctx.dealId,
          note: 'Automated simulation: wire for deal funding.',
        });
        env.log(`Buyer filed a bank-transfer request for ${transfer.amount} ${transfer.currency}.`);
        return { transferId: transfer.id };
      },
    },
    {
      name: 'CONFIRMING_TRANSFER', delayBefore: 'bankWire',
      run: async (env) => {
        const settlxOp = await loginSettlxOp(env.apiUrl);
        const confirmed = await settlxOp.call('POST', `/v1/transfers/bank/${env.ctx.transferId}/confirm`, {});
        env.log(`Operator confirmed the wire — escrow funded, deal is ACTIVE. Explorer: ${confirmed.explorer ?? 'N/A'}`);
      },
    },
    { name: 'MILESTONE_CLAIM', delayBefore: 'transit', run: claimStep(1) },
    { name: 'MILESTONE_ACCEPT', delayBefore: 'buyerReview', run: acceptMilestoneStep(1) },
    {
      name: 'MILESTONE_RELEASE', delayBefore: 'operatorAction',
      run: async (env) => {
        await releaseMilestoneStep(1)(env);
        env.log(`Deal COMPLETED via the fiat-funding path.`);
      },
    },
  ];
}

// ===========================================================================
// bilateral-amendment
// ===========================================================================

function bilateralAmendmentSteps(): Step[] {
  const milestones = evenSplitMilestones(1);
  return [
    { name: 'CREATING_DEAL', run: (env) => createDealStep(env, milestones, 'CRYPTO') },
    { name: 'PROPOSED', run: submitStep },
    { name: 'SELLER_REVIEW', delayBefore: 'sellerReview', run: sellerAcceptStep },
    { name: 'FINALISING', delayBefore: 'operatorAction', run: finaliseStep },
    {
      name: 'AMENDMENT_PROPOSED', delayBefore: 'transit',
      run: async (env) => {
        const seller = await loginSeller(env.apiUrl);
        const amendment = await seller.call('POST', `/v1/deals/${env.ctx.dealId}/amendments`, {
          description: 'Shipment delayed 5 days due to port congestion — revised delivery window proposed.',
        });
        env.log(`Seller proposed an amendment: "${amendment.description}".`);
        return { amendmentId: amendment.id };
      },
    },
    {
      name: 'AMENDMENT_ACCEPTED', delayBefore: 'amendmentReview',
      run: async (env) => {
        const buyer = await loginBuyer(env.apiUrl);
        await buyer.call('POST', `/v1/deals/${env.ctx.dealId}/amendments/${env.ctx.amendmentId}/accept`);
        env.log(`Buyer accepted the amendment. Paper trail recorded — no escrow or state-machine impact.`);
      },
    },
    { name: 'MILESTONE_CLAIM', delayBefore: 'transit', run: claimStep(1) },
    { name: 'MILESTONE_ACCEPT', delayBefore: 'buyerReview', run: acceptMilestoneStep(1) },
    {
      name: 'MILESTONE_RELEASE', delayBefore: 'operatorAction',
      run: async (env) => {
        await releaseMilestoneStep(1)(env);
        env.log(`Deal COMPLETED.`);
      },
    },
  ];
}

// ===========================================================================
// Legacy single-shot flow (kept for coverage — real UI rarely uses it)
// ===========================================================================

async function legacyCreateDealStep(env: StepEnv) {
  const { fundingCurrency, payoutCurrency } = fundingLine(env);
  const buyer = await loginBuyer(env.apiUrl);
  const seller = await loginSeller(env.apiUrl);
  env.log(`Creating deal on deal-engine API for ${env.amount} ${fundingCurrency}...`);
  const deal = await buyer.call('POST', '/v1/deals', {
    sellerId: seller.userId,
    fundingCurrency, payoutCurrency,
    totalAmount: String(env.amount),
    feeBps: env.params.feeBps ?? 200,
    buyerCountry: env.buyerCountry,
    ...complianceFields(env),
    ...(env.params.productType ? { productType: env.params.productType } : {}),
    ...(env.params.incoterm ? { incoterm: env.params.incoterm } : {}),
    ...(env.params.destinationPort ? { destinationPort: env.params.destinationPort } : {}),
  });
  env.log(`Deal created with Engine ID: ${deal.id}`);
  return { dealId: deal.id };
}

function legacyPerfectGlobalTradeSteps(): Step[] {
  return [
    { name: 'CREATING_DEAL', run: legacyCreateDealStep },
    {
      name: 'COMPLIANCE', delayBefore: 'operatorAction',
      run: async (env) => {
        const settlxOp = await loginSettlxOp(env.apiUrl);
        await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/compliance`);
        env.log(`Compliance cleared.`);
      },
    },
    {
      name: 'ESCROW', delayBefore: 'operatorAction',
      run: async (env) => {
        const settlxOp = await loginSettlxOp(env.apiUrl);
        env.log(`Provisioning 2-of-3 Escrow...`);
        await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/escrow`);
      },
    },
    {
      name: 'INSPECTION', delayBefore: 'transit',
      run: async (env) => {
        const settlxOp = await loginSettlxOp(env.apiUrl);
        await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/inspection`);
      },
    },
    {
      name: 'CONDITIONS', delayBefore: 'operatorAction',
      run: async (env) => {
        const settlxOp = await loginSettlxOp(env.apiUrl);
        await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/conditions`);
        env.log(`Conditions met. Preparing release...`);
      },
    },
    {
      name: 'RELEASE', delayBefore: 'operatorAction',
      run: async (env) => {
        const settlxOp = await loginSettlxOp(env.apiUrl);
        const delubacOp = await loginDelubacOp(env.apiUrl);
        await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/release/propose`, {
          rationale: 'Automated simulation: all conditions met.',
        });
        const releaseRes = await delubacOp.call('POST', `/v1/deals/${env.ctx.dealId}/release/cosign`, {
          rationale: 'Automated simulation: co-signing release.',
        });
        env.log(`Deal Released! Explorer: ${releaseRes.explorer || 'N/A'}`);
      },
    },
  ];
}

function legacyDisputedTradeSteps(): Step[] {
  return [
    { name: 'CREATING_DEAL', run: legacyCreateDealStep },
    {
      name: 'COMPLIANCE', delayBefore: 'operatorAction',
      run: async (env) => {
        const settlxOp = await loginSettlxOp(env.apiUrl);
        await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/compliance`);
        env.log(`Compliance cleared.`);
      },
    },
    {
      name: 'ESCROW', delayBefore: 'operatorAction',
      run: async (env) => {
        const settlxOp = await loginSettlxOp(env.apiUrl);
        env.log(`Provisioning 2-of-3 Escrow...`);
        await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/escrow`);
      },
    },
    {
      name: 'INSPECTION', delayBefore: 'transit',
      run: async (env) => {
        const settlxOp = await loginSettlxOp(env.apiUrl);
        await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/inspection`);
        env.log(`Goods received and escrow funded.`);
      },
    },
    {
      name: 'DISPUTED', delayBefore: 'buyerReview',
      run: async (env) => {
        env.log(`Buyer disputes: goods received do not conform to the purchase order. Raising a dispute instead of releasing...`);
        const settlxOp = await loginSettlxOp(env.apiUrl);
        const delubacOp = await loginDelubacOp(env.apiUrl);
        await settlxOp.call('POST', `/v1/deals/${env.ctx.dealId}/refund/propose`, {
          rationale: 'Simulated dispute: goods did not conform on inspection.',
        });
        const refundRes = await delubacOp.call('POST', `/v1/deals/${env.ctx.dealId}/refund/cosign`, {
          rationale: 'Simulated dispute: co-signing arbitrated refund to buyer.',
        });
        env.log(`Dispute arbitrated — buyer refunded ${refundRes.refundedAmount ?? ''}. Explorer: ${refundRes.explorer || 'N/A'}`);
        return { __final: 'COMPLETED (REFUNDED)' };
      },
    },
  ];
}

function complianceBlockSteps(): Step[] {
  return [
    {
      name: 'CREATING_DEAL',
      run: async (env) => {
        env.log(`Creating deal with sanctioned user...`);
        env.log(`NOTE: illustrative only — deal-engine's /compliance endpoint always clears KYC/sanctions and has no failure-injection point today, so this scenario stops short of any real API call.`);
      },
    },
    {
      name: 'BLOCKED_BY_COMPLIANCE', delayBefore: 'operatorAction',
      run: async (env) => {
        env.log(`Sanctions hit detected on the buyer.`);
        return { __final: 'BLOCKED_BY_COMPLIANCE' };
      },
    },
  ];
}

export function getSteps(scenario: string): Step[] {
  switch (scenario) {
    case 'milestone-happy-path': return milestoneHappyPathSteps();
    case 'milestone-dispute': return milestoneDisputeSteps();
    case 'seller-rejects-deal': return sellerRejectsDealSteps();
    case 'fiat-funding': return fiatFundingSteps();
    case 'bilateral-amendment': return bilateralAmendmentSteps();
    case 'perfect-global-trade': return legacyPerfectGlobalTradeSteps();
    case 'disputed-trade': return legacyDisputedTradeSteps();
    case 'compliance-block': return complianceBlockSteps();
    default: throw new Error(`unknown scenario: ${scenario}`);
  }
}

/** HS code by product category, for simulated deals (AML: required to open one). */
const SIM_HS_CODES: Record<string, string> = {
  AGRI: '080131', METALS: '740311', MACHINERY: '842952', TEXTILE: '520100',
  CHEMICALS: '310230', ENERGY: '271012', OTHER: '999999',
};

function complianceFields(env: { buyerCountry: string; params: Record<string, any> }) {
  return {
    hsCode: env.params.hsCode ?? SIM_HS_CODES[env.params.productType ?? 'AGRI'] ?? '080131',
    originCountry: String(env.params.originCountry ?? env.params.sellerCountry ?? 'SN').toUpperCase(),
    destinationCountry: String(env.params.destinationCountry ?? env.buyerCountry).toUpperCase(),
  };
}
