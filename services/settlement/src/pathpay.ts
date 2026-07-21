import { Asset, Operation, TransactionBuilder, BASE_FEE, Keypair } from '@stellar/stellar-sdk';
import { server, NETWORK } from './stellar';

// Build a strict-receive path payment from the 2-of-3 escrow:
// escrow SENDS EURC (up to sendMax), seller RECEIVES an exact USDC amount.
// strict-receive guarantees the seller's payout; sendMax is the slippage guard.
export async function buildPathPaymentRelease(
  escrowPublicKey: string,
  destination: string,
  sendAsset: Asset,     // EURC
  sendMax: string,      // max EURC to spend (slippage guard)
  destAsset: Asset,     // USDC
  destAmount: string,   // exact USDC the seller receives
) {
  const account = await server.loadAccount(escrowPublicKey);
  return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(Operation.pathPaymentStrictReceive({
      sendAsset, sendMax, destination, destAsset, destAmount, path: [],
    }))
    .setTimeout(120)
    .build();
}

export { Keypair };
