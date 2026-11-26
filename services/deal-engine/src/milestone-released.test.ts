import { recordMilestoneReleased, type MilestoneReleasedDeps } from './milestone-released';

const DEAL = 'deal-1';
const M = { id: 'm-2', seq: 2 };
const DEADLINE = new Date('2027-03-01T00:00:00Z');

function deps(over: {
  closeEscrow?: () => Promise<{ txHash: string; amount: string } | null>; refundDeadline?: () => Promise<Date | null>;
  completePurchaseOfSale?: () => Promise<void>; paySupplier?: () => Promise<unknown>;
} = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const warned: string[] = [];
  const d: MilestoneReleasedDeps = {
    repo: {
      markMilestoneReleased: async (dealId, m, patch) => { calls.push(['markMilestoneReleased', dealId, m.id, patch]); },
      markMilestoneProposalExecuted: async (dealId, id, txHash) => { calls.push(['markMilestoneProposalExecuted', dealId, id, txHash]); },
      recordSettlement: async (dealId, txHash) => { calls.push(['recordSettlement', dealId, txHash]); },
      maybeComplete: async (dealId) => { calls.push(['maybeComplete', dealId]); },
      completePurchaseOfSale: async (dealId) => { calls.push(['completePurchaseOfSale', dealId]); if (over.completePurchaseOfSale) await over.completePurchaseOfSale(); },
      recordBufferRefund: async (dealId, amount, txHash) => { calls.push(['recordBufferRefund', dealId, amount, txHash]); },
      setRefundDeadline: async (dealId, at) => { calls.push(['setRefundDeadline', dealId, at]); },
    },
    orch: {
      closeEscrow: async (dealId) => { calls.push(['closeEscrow', dealId]); return over.closeEscrow ? over.closeEscrow() : { txHash: '', amount: '1240.00' }; },
      refundDeadline: async (dealId) => { calls.push(['refundDeadline', dealId]); return over.refundDeadline ? over.refundDeadline() : DEADLINE; },
    },
    closeInspectionOnRelease: async (dealId, seq) => { calls.push(['closeInspectionOnRelease', dealId, seq]); },
    warn: (_detail, message) => { warned.push(message); },
    ...(over.paySupplier ? { paySupplier: async (dealId: string, seq: number) => { calls.push(['paySupplier', dealId, seq]); return over.paySupplier!(); } } : {}),
  };
  return { d, calls, warned, names: () => calls.map((c) => c[0]) };
}

describe('what a released milestone leaves in the database', () => {
  it('a tranche that leaves the deal open: the milestone RELEASED, its proposal executed, its inspection closed, the settlement recorded, the deadline moved', async () => {
    const w = deps();
    await recordMilestoneReleased(w.d, DEAL, M, '0xrelease', false);
    expect(w.names()).toEqual([
      'markMilestoneReleased', 'markMilestoneProposalExecuted', 'closeInspectionOnRelease', 'recordSettlement', 'refundDeadline', 'setRefundDeadline',
    ]);
    expect(w.calls[0]).toEqual(['markMilestoneReleased', DEAL, 'm-2', { txHash: '0xrelease', releasedAt: expect.any(Date) }]);
    expect(w.calls[1]).toEqual(['markMilestoneProposalExecuted', DEAL, 'm-2', '0xrelease']);
    expect(w.calls[2]).toEqual(['closeInspectionOnRelease', DEAL, 2]);
    expect(w.calls[3]).toEqual(['recordSettlement', DEAL, '0xrelease']);
    expect(w.calls.at(-1)).toEqual(['setRefundDeadline', DEAL, DEADLINE]);
  });

  it('the last tranche: the deal completes and its escrow closes, the unspent fund recorded as gone back to the buyer', async () => {
    const w = deps();
    await recordMilestoneReleased(w.d, DEAL, M, '0xlast', true);
    expect(w.names()).toEqual([
      'markMilestoneReleased', 'markMilestoneProposalExecuted', 'closeInspectionOnRelease', 'recordSettlement',
      'maybeComplete', 'completePurchaseOfSale', 'closeEscrow', 'recordBufferRefund', 'refundDeadline', 'setRefundDeadline',
    ]);
    expect(w.calls).toContainEqual(['recordBufferRefund', DEAL, '1240.00', '']);
  });

  it("the last tranche of a back-to-back sale: a purchase completion that fails is logged and the escrow still closes", async () => {
    const w = deps({ completePurchaseOfSale: async () => { throw new Error('connection reset'); } });
    await recordMilestoneReleased(w.d, DEAL, M, '0xlast', true);
    expect(w.names()).toEqual([
      'markMilestoneReleased', 'markMilestoneProposalExecuted', 'closeInspectionOnRelease', 'recordSettlement',
      'maybeComplete', 'completePurchaseOfSale', 'closeEscrow', 'recordBufferRefund', 'refundDeadline', 'setRefundDeadline',
    ]);
    expect(w.warned).toEqual(['back-to-back purchase completion skipped']);
  });

  it('records no refund when the fund was spent, and carries on when the escrow cannot be closed or its deadline read', async () => {
    const spent = deps({ closeEscrow: async () => ({ txHash: '', amount: '0' }) });
    await recordMilestoneReleased(spent.d, DEAL, M, '0xlast', true);
    expect(spent.names()).not.toContain('recordBufferRefund');

    const failing = deps({ closeEscrow: async () => { throw new Error('the escrow is Active, not Settled'); }, refundDeadline: async () => { throw new Error('rpc down'); } });
    await recordMilestoneReleased(failing.d, DEAL, M, '0xlast', true);
    expect(failing.names()).not.toContain('recordBufferRefund');
    expect(failing.names()).not.toContain('setRefundDeadline');
    expect(failing.warned).toEqual(['escrow close skipped']);
  });

  it("a back-to-back sale's release pays its supplier once the rest of its bookkeeping is done, on every release", async () => {
    const w = deps({ paySupplier: async () => 'PAID' });
    await recordMilestoneReleased(w.d, DEAL, M, '0xrelease', false);
    expect(w.names()).toEqual([
      'markMilestoneReleased', 'markMilestoneProposalExecuted', 'closeInspectionOnRelease', 'recordSettlement', 'refundDeadline', 'setRefundDeadline', 'paySupplier',
    ]);
    expect(w.calls.at(-1)).toEqual(['paySupplier', DEAL, 2]);
    const last = deps({ paySupplier: async () => 'PAID' });
    await recordMilestoneReleased(last.d, DEAL, M, '0xlast', true);
    expect(last.names()).toEqual([
      'markMilestoneReleased', 'markMilestoneProposalExecuted', 'closeInspectionOnRelease', 'recordSettlement',
      'maybeComplete', 'completePurchaseOfSale', 'closeEscrow', 'recordBufferRefund', 'refundDeadline', 'setRefundDeadline', 'paySupplier',
    ]);
  });

  it("a supplier payment that fails is warned and left to the rails pass: the deal still settles and its escrow closes", async () => {
    const w = deps({ paySupplier: async () => { throw new Error('rpc down'); } });
    await recordMilestoneReleased(w.d, DEAL, M, '0xlast', true);
    expect(w.names()).toEqual([
      'markMilestoneReleased', 'markMilestoneProposalExecuted', 'closeInspectionOnRelease', 'recordSettlement',
      'maybeComplete', 'completePurchaseOfSale', 'closeEscrow', 'recordBufferRefund', 'refundDeadline', 'setRefundDeadline', 'paySupplier',
    ]);
    expect(w.warned).toEqual(['back-to-back supplier payment deferred to the rails pass']);
  });
});
