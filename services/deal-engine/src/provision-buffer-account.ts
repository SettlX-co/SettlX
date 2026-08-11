import 'dotenv/config';
import { Keypair } from '@stellar/stellar-sdk';
import { ensureTrustline } from '@settlx/settlement';
import { secretOrUndefined } from './secrets';

/**
 * Create the pooled BUFFER_ACCOUNT for deals provisioned before the buffer
 * moved into the escrow contract.
 *
 * Only those legacy deals need it. Their contracts were constructed with
 * `buffer_total = 0`, so their ancillary buffer has nowhere on-chain to live
 * and must come from the shared pool — and `pnpm checkup` counts how many are
 * still open. When that count reaches zero this account can be retired
 * permanently: it is the largest single-signature exposure on the platform,
 * one key holding every active deal's ancillary reserve at once. Nothing
 * provisioned from now on will ever use it.
 *
 * TESTNET ONLY. It funds via Friendbot and prints the secret to stdout, which
 * is acceptable for a demo account holding play money and is not acceptable for
 * anything else. On a real network this account would be created and its key
 * held the way the quorum keys are.
 */

const HORIZON = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org';

async function friendbot(pub: string): Promise<void> {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
  // 400 means the account already exists, which is a success for our purpose.
  if (!r.ok && r.status !== 400) {
    throw new Error(`friendbot failed for ${pub}: ${r.status} ${await r.text().catch(() => '')}`);
  }
}

/**
 * Friendbot answers before the funding transaction is queryable, so a
 * changeTrust submitted immediately afterwards fails with `txNoAccount` — the
 * source account genuinely does not exist yet as far as the next node is
 * concerned. The account ends up funded with no trustlines, which is the worst
 * outcome: it looks provisioned and cannot receive a single token.
 */
async function waitForAccount(pub: string, attempts = 12): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    const r = await fetch(`${HORIZON}/accounts/${pub}`).catch(() => null);
    if (r?.ok) return;
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error(`account ${pub} was funded but is still not queryable after ${attempts} attempts`);
}

/** Reports which assets the account can actually hold. */
async function trustlines(pub: string): Promise<string[]> {
  const r = await fetch(`${HORIZON}/accounts/${pub}`).catch(() => null);
  if (!r?.ok) return [];
  const body = await r.json() as { balances?: Array<{ asset_code?: string }> };
  return (body.balances ?? []).map((b) => b.asset_code).filter(Boolean) as string[];
}

async function main() {
  const passphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? '';
  if (!passphrase.includes('Test')) {
    throw new Error(
      `refusing to run against ${JSON.stringify(passphrase)} — this script funds via Friendbot ` +
      'and prints a secret key, which is testnet-only behaviour',
    );
  }

  // Idempotent, deliberately. An account whose trustlines failed to establish
  // is funded but cannot receive a single token, and refusing to touch it
  // because the secret is already configured would leave no way to repair it
  // short of abandoning the account and minting a new one.
  const existing = secretOrUndefined('BUFFER_ACCOUNT_SECRET');
  const kp = existing ? Keypair.fromSecret(existing) : Keypair.random();

  if (existing) {
    console.log(`BUFFER_ACCOUNT_SECRET is already set (${kp.publicKey()}) — checking it over`);
  } else {
    console.log(`generated ${kp.publicKey()}`);
  }

  await friendbot(kp.publicKey());
  // Before any changeTrust. Friendbot answers ahead of the ledger, and a
  // trustline submitted into that gap fails as `txNoAccount`.
  await waitForAccount(kp.publicKey());
  console.log('funded and queryable');

  // Inspector fees are denominated in USDC, so that trustline is the one the
  // pool actually needs; EURC is added because a legacy EURC-payout deal would
  // otherwise fail at its first ancillary payment with an opaque error.
  const held = await trustlines(kp.publicKey());
  for (const currency of ['USDC', 'EURC'] as const) {
    if (held.includes(currency)) { console.log(`${currency} trustline already present`); continue; }
    await ensureTrustline(kp, currency).then(
      () => console.log(`${currency} trustline established`),
      (e) => console.log(`${currency} trustline FAILED: ${e.message}`),
    );
  }

  const after = await trustlines(kp.publicKey());
  const missing = (['USDC', 'EURC'] as const).filter((c) => !after.includes(c));
  if (missing.length) {
    console.error(
      `\nStill missing trustline(s): ${missing.join(', ')}. The pool cannot receive those\n` +
      'assets. Re-run this command — it is safe to repeat and will retry only what failed.',
    );
    process.exit(1);
  }
  console.log(`trustlines confirmed on chain: ${after.join(', ')}`);

  if (!existing) {
    console.log('\nAdd these two lines to services/deal-engine/.env, then restart:\n');
    console.log(`BUFFER_ACCOUNT_PUBKEY=${kp.publicKey()}`);
    console.log(`BUFFER_ACCOUNT_SECRET=${kp.secret()}`);
  }
  console.log(
    '\nThe pool still needs funding for the legacy deals that draw on it — mint USDC to\n' +
    `${kp.publicKey()}, at least the sum of their remaining bufferAmount.`,
  );
  process.exit(0);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
