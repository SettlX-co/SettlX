import {
  Keypair, Asset, Operation, TransactionBuilder, BASE_FEE,
} from '@stellar/stellar-sdk';
import { server, NETWORK } from './stellar';

// ---------------------------------------------------------------------------
// Asset configuration. On TESTNET we issue our own USDC/EURC (no live Circle
// issuer with SDEX liquidity exists on testnet). On MAINNET these are swapped
// for Circle's canonical issuers — a single config change, no code change.
//
//   Mainnet (verify before use):
//     USDC issuer: GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN
//     EURC issuer: GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2
// ---------------------------------------------------------------------------
export function makeAssets(issuerPublicKey: string) {
  return {
    USDC: new Asset('USDC', issuerPublicKey),
    EURC: new Asset('EURC', issuerPublicKey),
  };
}

// The issuer public key for the current network (testnet: our test issuer).
export function assetIssuer(): string {
  const issuer = process.env.ASSET_ISSUER_PUBKEY;
  if (!issuer) throw new Error('Missing ASSET_ISSUER_PUBKEY in environment (.env).');
  return issuer;
}

export function assets() {
  return makeAssets(assetIssuer());
}

// --- The helpers below are TESTNET-ONLY plumbing to simulate Circle. --------
// On mainnet, USDC/EURC already exist with real liquidity and these are unused.

// Issuer sends `amount` of `asset` to `to` (must already trust the asset).
export async function issueAsset(issuer: Keypair, to: string, asset: Asset, amount: string) {
  const account = await server.loadAccount(issuer.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(Operation.payment({ destination: to, asset, amount }))
    .setTimeout(120)
    .build();
  tx.sign(issuer);
  await server.submitTransaction(tx);
}

// Market maker posts FX liquidity for the EURC -> USDC path payment (~1:1).
export async function postFxOffer(maker: Keypair, usdc: Asset, eurc: Asset, amount: string) {
  const account = await server.loadAccount(maker.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK })
    .addOperation(Operation.manageSellOffer({
      selling: usdc, buying: eurc, amount, price: '1',
    }))
    .setTimeout(120)
    .build();
  tx.sign(maker);
  await server.submitTransaction(tx);
}

export { Asset };
