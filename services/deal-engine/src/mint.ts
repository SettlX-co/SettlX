import 'dotenv/config';
import { mintToAccount, tokenBalance, sacFor, fromI128Stroops } from '@settlx/settlement';
import { DealRepository } from './deal.repository';
import { initSecrets, secretOrUndefined, PLATFORM_SECRETS } from './secrets';
import { setSecretResolver } from '@settlx/settlement';

/**
 * Mint test currency for a demo.
 *
 * On testnet "funding" is the issuer minting — there is no real deposit rail —
 * so this is how a wallet gets a balance. Note that a deal does NOT need the
 * buyer to hold a balance first: activation mints the invoice and buffer
 * straight into the escrow contract. You need this for the wallet page to show
 * something, for withdrawals, and for cross-currency deals, where the buyer's
 * own account is the source of the SDEX swap.
 *
 * Address by email, not by G-address: nobody running a demo knows the wallet
 * addresses, and looking them up means decrypting a blind-indexed email — which
 * this already has the key service to do.
 *
 *   MINT_EMAIL=buyer@demo.settlx MINT_AMOUNT=5000 pnpm mint
 *   MINT_TO=GABC... MINT_AMOUNT=250 MINT_CURRENCY=EURC pnpm mint
 *
 * Testnet only: it refuses to run against any other network, because there it
 * would be minting an asset someone might treat as real.
 */

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}

async function main() {
  const passphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? '';
  if (!passphrase.includes('Test')) {
    throw new Error(`refusing to mint on ${JSON.stringify(passphrase)} — this is a testnet-only tool`);
  }

  await initSecrets(PLATFORM_SECRETS);
  setSecretResolver(secretOrUndefined);

  const currency = (process.env.MINT_CURRENCY ?? 'USDC').toUpperCase() as 'USDC' | 'EURC';
  if (currency !== 'USDC' && currency !== 'EURC') throw new Error('MINT_CURRENCY must be USDC or EURC');

  const amount = process.env.MINT_AMOUNT ?? '1000';
  if (!/^\d+(\.\d{1,7})?$/.test(amount) || Number(amount) <= 0) {
    throw new Error(`MINT_AMOUNT must be a positive number with at most 7 decimals, got ${JSON.stringify(amount)}`);
  }

  let to = process.env.MINT_TO;
  if (!to) {
    const repo = new DealRepository();
    const email = req('MINT_EMAIL').trim().toLowerCase();
    const customer = await repo.findCustomerByEmail(email);
    if (!customer) throw new Error(`no customer found for ${email} — set MINT_TO with a G... address instead`);
    // The ACCOUNT-level wallet. Per-deal addresses (§R10) exist to keep a
    // party's deals unlinkable; minting into one would tie this top-up to that
    // specific deal on the public ledger.
    to = await repo.walletForUser(customer.userId);
    console.log(`${email} -> ${to}`);
  }
  if (!/^G[A-Z2-7]{55}$/.test(to)) throw new Error(`destination must be a G... public key, got ${to}`);

  const sac = sacFor(currency);
  const before = await tokenBalance(sac, to).catch(() => 0n);
  const tx = await mintToAccount(sac, to, amount);
  const after = await tokenBalance(sac, to).catch(() => 0n);

  console.log(`minted ${amount} ${currency}`);
  console.log(`balance ${fromI128Stroops(before)} -> ${fromI128Stroops(after)}`);
  console.log(`tx https://stellar.expert/explorer/testnet/tx/${tx}`);
  process.exit(0);
}

main().catch((e) => {
  // A missing trustline is the common failure and its raw error is opaque.
  const msg = e?.message ?? String(e);
  console.error('MINT FAILED:', msg);
  if (/trustline|op_no_trust/i.test(msg)) {
    console.error('The destination has no trustline for that asset. User wallets get one at provisioning — check the wallet was provisioned.');
  }
  process.exit(1);
});
