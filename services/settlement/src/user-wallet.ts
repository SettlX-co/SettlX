import {
  Keypair, Asset, Operation, TransactionBuilder, Horizon, Networks, BASE_FEE,
} from '@stellar/stellar-sdk';

const HORIZON = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
const PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const server = new Horizon.Server(HORIZON);

function req(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var ${k}`);
  return v;
}
function platformSigner(): Keypair {
  return Keypair.fromSecret(req('PLATFORM_SIGNER_SECRET'));
}
function fxAssets() {
  const issuer = req('ASSET_ISSUER_PUBKEY');
  return { usdc: new Asset('USDC', issuer), eurc: new Asset('EURC', issuer) };
}

async function fundFriendbot(pub: string) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
  if (!r.ok) throw new Error(`friendbot failed for ${pub}: ${r.status}`);
}

async function submit(signers: Keypair[], source: string, ops: any[]): Promise<string> {
  const acc = await server.loadAccount(source);
  let b = new TransactionBuilder(acc, { fee: BASE_FEE, networkPassphrase: PASSPHRASE });
  for (const op of ops) b = b.addOperation(op);
  const tx = b.setTimeout(120).build();
  for (const s of signers) tx.sign(s);
  return (await server.submitTransaction(tx)).hash;
}

/**
 * Provision a custodial user wallet:
 *   1. generate a throwaway keypair
 *   2. fund + create the account (friendbot on testnet)
 *   3. add USDC + EURC trustlines (signed by the live generated key)
 *   4. add PLATFORM_SIGNER as a full-weight signer AND set the master key
 *      weight to 0 — atomically, in one transaction signed by the generated key
 *   5. DISCARD the generated secret. Only the public key is returned/stored.
 *
 * After step 4 the platform signer is the SOLE controller of the wallet.
 */
export async function provisionUserWallet(): Promise<{ publicKey: string }> {
  const platform = platformSigner();
  const { usdc, eurc } = fxAssets();

  // 1-2. generate + fund
  const user = Keypair.random();
  await fundFriendbot(user.publicKey());

  // 3. trustlines (user still controls its own key here)
  await submit([user], user.publicKey(), [
    Operation.changeTrust({ asset: usdc }),
    Operation.changeTrust({ asset: eurc }),
  ]);

  // 4. hand control to the platform signer, then disable the master key.
  //    setOptions: add platform signer (weight 1), then set masterWeight 0 and
  //    thresholds to 1 so the platform signer alone authorizes everything.
  await submit([user], user.publicKey(), [
    Operation.setOptions({
      signer: { ed25519PublicKey: platform.publicKey(), weight: 1 },
    }),
    Operation.setOptions({
      masterWeight: 0,
      lowThreshold: 1,
      medThreshold: 1,
      highThreshold: 1,
    }),
  ]);

  // 5. discard `user` secret — it is never persisted or returned.
  return { publicKey: user.publicKey() };
}

/**
 * Pay tokens FROM a platform-controlled user wallet (internal moves, or the
 * on-chain half of a withdrawal). Signed by the platform signer.
 */
export async function payFromUserWallet(
  fromPublicKey: string,
  destination: string,
  asset: 'USDC' | 'EURC',
  amount: string,
): Promise<string> {
  const platform = platformSigner();
  const { usdc, eurc } = fxAssets();
  const a = asset === 'USDC' ? usdc : eurc;
  return submit([platform], fromPublicKey, [
    Operation.payment({ destination, asset: a, amount }),
  ]);
}
