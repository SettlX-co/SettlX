import { cancelActor, cancelRefusal, finaliseUnderWay, fundingClaimRefusal, permitBeforeCancel } from './deal-cancel';
import { CurrencyTokenMissingError } from './fiat/banks';

const buyer = { role: 'CUSTOMER', userId: 'u-buyer' };
const seller = { role: 'CUSTOMER', userId: 'u-seller' };
const settlx = { role: 'OPERATOR', userId: 'op', institution: 'SETTLX' };
const delubac = { role: 'OPERATOR', userId: 'op2', institution: 'DELUBAC' };
const accepted = { buyerId: 'u-buyer', state: 'ACCEPTED', context: { escrowFunded: false } };
const facts = { caller: buyer, deal: accepted, onChain: null, fundingUnderWay: false };

describe('cancelActor', () => {
  it('is the buyer of the deal, or a SettlX operator', () => {
    expect(cancelActor(buyer, accepted)).toBe('BUYER');
    expect(cancelActor(settlx, accepted)).toBe('SETTLX');
  });
  it('is nobody else: the seller, another customer, the custodian', () => {
    expect(cancelActor(seller, accepted)).toBeNull();
    expect(cancelActor({ role: 'CUSTOMER', userId: 'u-other' }, accepted)).toBeNull();
    expect(cancelActor(delubac, accepted)).toBeNull();
    expect(cancelActor({ role: 'CUSTOMER', userId: 'u-buyer' }, { buyerId: null })).toBeNull();
  });
});

describe('cancelRefusal', () => {
  it('lets the buyer or SettlX cancel an accepted deal whose escrow is not funded', () => {
    expect(cancelRefusal(facts)).toBeNull();
    expect(cancelRefusal({ ...facts, caller: settlx })).toBeNull();
  });

  it('lets a draft or a proposal be cancelled too', () => {
    expect(cancelRefusal({ ...facts, deal: { ...accepted, state: 'DRAFT' } })).toBeNull();
    expect(cancelRefusal({ ...facts, deal: { ...accepted, state: 'PROPOSED' } })).toBeNull();
  });

  it('lets an escrow created on chain but holding nothing be cancelled', () => {
    expect(cancelRefusal({ ...facts, onChain: 'Created' })).toBeNull();
    expect(cancelRefusal({ ...facts, onChain: 'None' })).toBeNull();
  });

  it('answers not found for no deal, and refuses anyone but the buyer or SettlX', () => {
    expect(cancelRefusal({ ...facts, deal: null })).toMatchObject({ status: 404 });
    expect(cancelRefusal({ ...facts, caller: seller })).toMatchObject({ status: 403 });
    expect(cancelRefusal({ ...facts, caller: delubac })).toMatchObject({ status: 403 });
  });

  it('refuses a funded deal: by its flag, its state, or its escrow on chain', () => {
    const refused = { status: 409, code: 'DEAL_NOT_CANCELLABLE' };
    expect(cancelRefusal({ ...facts, deal: { ...accepted, context: { escrowFunded: true } } })).toMatchObject(refused);
    for (const state of ['ACTIVE', 'COMPLETED', 'DISPUTED', 'REFUNDED', 'CANCELLED', 'SETTLED']) {
      expect(cancelRefusal({ ...facts, deal: { ...accepted, state } })).toMatchObject(refused);
    }
    for (const onChain of ['Funded', 'Active', 'Settled', 'Refunded', 'Disputed']) {
      expect(cancelRefusal({ ...facts, onChain })).toMatchObject(refused);
    }
  });

  it('refuses while the finalisation that funds it is under way', () => {
    expect(cancelRefusal({ ...facts, fundingUnderWay: true })).toMatchObject({ status: 409, code: 'DEAL_NOT_CANCELLABLE' });
  });
});

describe('finaliseUnderWay', () => {
  it('is a finalisation still open with its quorum met', () => {
    expect(finaliseUnderWay({ status: 'PROPOSED', threshold: 2, approvals: [{}, {}] })).toBe(true);
  });
  it('is not one waiting for its second approval, one executed or cancelled, or none', () => {
    expect(finaliseUnderWay({ status: 'PROPOSED', threshold: 2, approvals: [{}] })).toBe(false);
    expect(finaliseUnderWay({ status: 'EXECUTED', threshold: 2, approvals: [{}, {}] })).toBe(false);
    expect(finaliseUnderWay({ status: 'CANCELLED', threshold: 2, approvals: [{}] })).toBe(false);
    expect(finaliseUnderWay(null)).toBe(false);
  });
});

describe('funding claimed: the deal is being funded (cosign execute, wire confirm)', () => {
  it('makes an accepted deal not cancellable', () => {
    expect(cancelRefusal({ ...facts, deal: { ...accepted, context: { escrowFunded: false, fundingClaimed: true } } }))
      .toMatchObject({ status: 409, code: 'DEAL_NOT_CANCELLABLE' });
  });
});

describe('fundingClaimRefusal: who may start funding a deal', () => {
  it('lets an accepted deal, not funded and not claimed, be claimed', () => {
    expect(fundingClaimRefusal({ state: 'ACCEPTED', context: { escrowFunded: false } })).toBeNull();
    expect(fundingClaimRefusal({ state: 'ACCEPTED', context: null })).toBeNull();
  });
  it('refuses a cancelled deal, a funded one, and one whose funding is already claimed', () => {
    expect(fundingClaimRefusal({ state: 'CANCELLED', context: {} })).toContain('ACCEPTED');
    expect(fundingClaimRefusal({ state: 'ACTIVE', context: {} })).toContain('ACCEPTED');
    expect(fundingClaimRefusal({ state: 'ACCEPTED', context: { escrowFunded: true } })).toContain('funded');
    expect(fundingClaimRefusal({ state: 'ACCEPTED', context: { fundingClaimed: true } })).toContain('already being funded');
  });
});

describe("the buyer's permit on a cancel, when the deal's token cannot be resolved", () => {
  const missing = async (): Promise<boolean> => { throw new CurrencyTokenMissingError('BTC'); };
  it('is asked as before while the token resolves: its answer stands, and no deposit is looked for', async () => {
    const holds = jest.fn(async () => true);
    expect(await permitBeforeCancel(async () => true, holds)).toBe(true);
    expect(await permitBeforeCancel(async () => false, holds)).toBe(false);
    expect(holds).not.toHaveBeenCalled();
  });
  it('is not asked of a deal nothing was paid into: the buyer may leave it', async () => {
    expect(await permitBeforeCancel(missing, async () => false)).toBe(true);
  });
  it('stays asked once money came in, which only the permit gives back; and no other failure is passed over', async () => {
    await expect(permitBeforeCancel(missing, async () => true)).rejects.toBeInstanceOf(CurrencyTokenMissingError);
    await expect(permitBeforeCancel(async () => { throw new Error('rpc down'); }, async () => false)).rejects.toThrow('rpc down');
    await expect(permitBeforeCancel(missing, async () => { throw new Error('db down'); })).rejects.toThrow('db down');
  });
});
