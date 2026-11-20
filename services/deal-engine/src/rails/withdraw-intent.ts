import { ethers } from 'ethers';

/**
 * What a holder signs to say where their withdrawal goes.
 *
 * The permit they sign alongside it lets the Issuer burn their balance, but
 * a permit names no destination. This does: the deal, the network, the
 * account and the amount, so SettlX cannot pay their money anywhere else.
 * Signed with the same deal key, and checked before the withdrawal is
 * accepted.
 */
export const WITHDRAW_TYPES = {
  Withdraw: [
    { name: 'dealId', type: 'string' },
    { name: 'network', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'amount', type: 'uint256' },
    { name: 'permitDeadline', type: 'uint256' },
  ],
};

export function withdrawIntentPayload(chainId: bigint, v: {
  dealId: string; network: string; destination: string; amount: bigint; permitDeadline: bigint;
}) {
  return {
    domain: { name: 'SettlX withdrawal', version: '1', chainId },
    types: WITHDRAW_TYPES,
    value: v,
  };
}

/** Did `holder` sign this withdrawal? */
export function signedBy(payload: ReturnType<typeof withdrawIntentPayload>, signature: string, holder: string): boolean {
  try {
    const who = ethers.verifyTypedData(payload.domain, payload.types, payload.value, signature);
    return ethers.getAddress(who) === ethers.getAddress(holder);
  } catch {
    return false;
  }
}
