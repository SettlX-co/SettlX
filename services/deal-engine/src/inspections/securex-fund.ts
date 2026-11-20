import { ethers } from 'ethers';
import type { Securex } from '@settlx/securex';
import { NONCE } from '../securex/nonces';
import type { SettlementDeps } from '../securex/settlement';
import { ChargeFailure, type FundPort, type TxState } from './order-machine';

/**
 * The buyer's guaranty fund on SecureX as the order machine's FundPort: what
 * is left in it, the inspection fee's charge, and what became of a charge.
 *
 * The machine decides what to do with a failed charge from how it failed, so
 * this port says how, from what it saw rather than from error messages:
 * nothing handed to the chain client yet is 'not-sent' (a charge the port
 * gives up on before then is stopped from sending at all); a mined revert is
 * 'reverted'; anything else after the hand-off, a timeout of its own
 * included, is 'unknown' and carries the transaction's hash when the client
 * knew it.
 */

/**
 * How long the port waits for a charge before calling its outcome unknown:
 * well inside the machine's settle horizon (CHARGE_SETTLE_MS, 15 minutes), and
 * past the chain client's own receipt deadline (150 s), which normally answers first.
 */
export const CHARGE_TIMEOUT_MS = 5 * 60 * 1000;

/** An offer's price (two decimals at most) in the fund token's base units: exact, never rounded. */
export function feeBaseUnits(price: string, decimals: number): bigint {
  return ethers.parseUnits(price, decimals);
}

/** The other way: base units as a fee with two decimals, or null when they are not a whole number of cents above zero (never rounded). */
export function feeText(amount: bigint, decimals: number): string | null {
  if (amount <= 0n) return null;
  const [whole, frac = ''] = ethers.formatUnits(amount, decimals).split('.');
  const cents = frac.replace(/0+$/, '');
  if (cents.length > 2) return null;
  const fee = `${whole}.${cents.padEnd(2, '0')}`;
  return feeBaseUnits(fee, decimals) === amount ? fee : null;
}

export interface StoredSignature { signature: string; meta: any }
export type ChargeClient = Pick<Securex, 'chargeBuffer'>;

export interface SecurexFundDeps {
  /** The fund token's decimals. */
  decimals: number;
  /** The deal on the escrow (deals.escrow_contract_id); null before it is provisioned. */
  escrowDealId: string | null;
  /** The SettlX seat every inspection charge pays (the settlement's env.platform): the only payee a charge is a fee to. */
  payee: string;
  sx: Pick<Securex, 'readDeal' | 'nonceUsed' | 'chargeBuffer' | 'chargeOf'>;
  /** The fee accepted on the milestone's order in that charge slot (InspectionOrder.feeAmount), null when none is. */
  acceptedFee: (seq: number, slot: number) => Promise<string | null>;
  /** The buyer's signature kept for that charge (securex_signatures, under chargeActionName). */
  buyerSignature: (seq: number, slot: number) => Promise<StoredSignature | null>;
  /** The settlement's charge, paying with `signature` and no other, through `client`. */
  pay: (seq: number, slot: number, signature: StoredSignature, client: ChargeClient) => Promise<{ txHash: string }>;
  /** Read access to the chain, for what became of a transaction. */
  chain: Pick<ethers.Provider, 'getTransactionReceipt' | 'getTransaction'>;
  timeoutMs?: number;
  /** The server logger's error line: what became of a charge given up on. */
  logError?: (detail: Record<string, unknown>, message: string) => void;
}

/**
 * What the settlement's charge is given instead of its live wiring
 * (securex/runtime.ts securexSettlement overrides): the client that marks the
 * hand-off, and, for this charge, the one signature the port checked against
 * the accepted fee, never what is stored by then (a racing acceptance stores
 * its own). Every other step reads the stored signatures as before.
 */
export function chargeOverrides(
  actionName: string, signature: StoredSignature, client: ChargeClient, sx: SettlementDeps['sx'],
  stored: SettlementDeps['signatures'],
): Pick<SettlementDeps, 'sx' | 'signatures'> {
  return {
    sx: { ...sx, chargeBuffer: client.chargeBuffer },
    signatures: async (dealId, action) => (action === actionName ? { BUYER: signature } : stored(dealId, action)),
  };
}

function signedAmount(sig: StoredSignature): bigint | null {
  try {
    return BigInt(sig.meta?.amount ?? 0);
  } catch {
    return null;
  }
}

/** How a charge that threw failed, given whether the transaction had been handed to the chain client. */
export function classifyChargeError(e: unknown, handedOff: boolean): ChargeFailure {
  const err = (e ?? {}) as { message?: unknown; txHash?: unknown; receipt?: { status?: unknown; hash?: unknown } | null };
  const message = typeof err.message === 'string' ? err.message : String(e);
  if (!handedOff) return new ChargeFailure('not-sent', message);
  const hash = typeof err.txHash === 'string' ? err.txHash
    : typeof err.receipt?.hash === 'string' ? err.receipt.hash : undefined;
  if (err.receipt && err.receipt.status === 0) return new ChargeFailure('reverted', message, hash);
  return new ChargeFailure('unknown', message, hash);
}

export function securexFund(d: SecurexFundDeps): FundPort {
  const timeoutMs = d.timeoutMs ?? CHARGE_TIMEOUT_MS;
  const escrowId = (): string => {
    if (!d.escrowDealId) throw new Error('escrow not provisioned');
    return d.escrowDealId;
  };

  return {
    decimals: d.decimals,

    // The escrow refuses a charge beyond this too (DealEscrow.chargeBuffer: "exceeds buffer"); reading it first lets the buyer be told before signing anything.
    remaining: async () => {
      const onChain = await d.sx.readDeal(escrowId());
      return onChain.buffer - onChain.bufferSpent;
    },

    charge: async (seq, slot) => {
      const notSent = (message: string) => new ChargeFailure('not-sent', message);
      if (!d.escrowDealId) throw notSent('escrow not provisioned');
      const fee = await d.acceptedFee(seq, slot);
      if (!fee) throw notSent('the order in this charge slot has no accepted fee');
      const sig = await d.buyerSignature(seq, slot);
      if (!sig) throw notSent('the buyer has not signed this inspection fee');
      // The signature kept for the slot can be one given for another offer (a racing acceptance stores its own):
      // only one over exactly the accepted fee is paid, and that one is what the settlement is handed.
      if (signedAmount(sig) !== feeBaseUnits(fee, d.decimals)) {
        throw notSent("the buyer's signature kept for this charge is for another amount than the accepted fee");
      }

      // Given up on before the hand-off, a charge must never be sent after all: the machine
      // hands such an order back, and a debit landing later would be recorded nowhere.
      let handedOff = false;
      let abandoned = false;
      let gaveUp = false;
      const client: ChargeClient = {
        chargeBuffer: (...args) => {
          if (abandoned) throw new ChargeFailure('not-sent', 'this charge was given up on before it was sent');
          handedOff = true;
          return d.sx.chargeBuffer(...args);
        },
      };
      const paying = d.pay(seq, slot, sig, client);
      // A charge given up on still settles, with nobody waiting for it: its outcome is logged, never dropped.
      paying.then(
        (r) => { if (gaveUp) d.logError?.({ seq, slot, txHash: r.txHash }, 'a guaranty fund charge given up on was mined later'); },
        (e) => {
          if (gaveUp) d.logError?.({ seq, slot, err: (e as Error)?.message, txHash: (e as any)?.txHash }, 'a guaranty fund charge given up on failed later');
        },
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          // Decided here, in one step with reading handedOff: the wrapper above cannot send in between.
          gaveUp = true;
          if (!handedOff) abandoned = true;
          resolve('timeout');
        }, timeoutMs);
      });
      try {
        const r = await Promise.race([paying, timedOut]);
        if (r === 'timeout') {
          // Before the hand-off it is never sent now; after it, the transaction may still be mined.
          throw new ChargeFailure(abandoned ? 'not-sent' : 'unknown', `the charge had no outcome within ${timeoutMs} ms`);
        }
        return r;
      } catch (e) {
        if (e instanceof ChargeFailure) throw e;
        throw classifyChargeError(e, handedOff);
      } finally {
        clearTimeout(timer);
      }
    },

    // The escrow takes each charge nonce once: a used one is a charge that happened, whatever its sender was told.
    // Asked of the charge domain only: the same number spent by a release or any other operation moved no fee.
    chargeExecuted: async (seq, slot) => {
      if (!d.escrowDealId) return false;
      return d.sx.nonceUsed(d.escrowDealId, 'ChargeBuffer', NONCE.charge(seq, slot));
    },

    // The escrow's events carry no amount: the charge's own call, found through the deal's BufferCharged logs, says what it took.
    // The escrow takes any payee the buyer co-signs: a charge on this nonce that paid anyone but the SettlX seat is no fee.
    chargedFee: async (seq, slot) => {
      if (!d.escrowDealId) return null;
      const found = await d.sx.chargeOf(d.escrowDealId, NONCE.charge(seq, slot));
      if (!found) return null;
      if (!ethers.isAddress(found.to) || ethers.getAddress(found.to) !== ethers.getAddress(d.payee)) return { foreignPayee: true, txHash: found.txHash };
      const fee = feeText(found.amount, d.decimals);
      return fee ? { fee, txHash: found.txHash } : null;
    },

    txState: async (txHash): Promise<TxState> => {
      const receipt = await d.chain.getTransactionReceipt(txHash);
      if (receipt) {
        if (receipt.status === 1) return 'mined-ok';
        if (receipt.status === 0) return 'mined-reverted';
        throw new Error(`the receipt of ${txHash} has no status`);
      }
      return (await d.chain.getTransaction(txHash)) ? 'pending' : 'unknown-or-dropped';
    },
  };
}
