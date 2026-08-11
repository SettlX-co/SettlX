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

async function friendbot(pub: string): Promise<void> {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pub}`);
  // 400 means the account already exists, which is a success for our purpose.
  if (!r.ok && r.status !== 400) {
    throw new Error(`friendbot failed for ${pub}: ${r.status} ${await r.text().catch(() => '')}`);
  }
}

async function main() {
  const passphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? '';
  if (!passphrase.includes('Test')) {
    throw new Error(
      `refusing to run against ${JSON.stringify(passphrase)} — this script funds via Friendbot ` +
      'and prints a secret key, which is testnet-only behaviour',
    );
  }

  const existing = secretOrUndefined('BUFFER_ACCOUNT_SECRET');
  if (existing) {
    console.log(`BUFFER_ACCOUNT_SECRET is already set (${Keypair.fromSecret(existing).publicKey()}).`);
    console.log('Nothing to do. Delete it from .env first if you intend to replace it.');
    process.exit(0);
  }

  const kp = Keypair.random();
  console.log(`generated ${kp.publicKey()}`);

  await friendbot(kp.publicKey());
  console.log('funded via Friendbot');

  // Inspector fees are denominated in USDC, so that trustline is the one the
  // pool actually needs; EURC is added because a legacy EURC-payout deal would
  // otherwise fail at its first ancillary payment with an opaque error.
  for (const currency of ['USDC', 'EURC'] as const) {
    await ensureTrustline(kp, currency).then(
      () => console.log(`${currency} trustline established`),
      (e) => console.log(`${currency} trustline skipped: ${e.message}`),
    );
  }

  console.log('\nAdd these two lines to services/deal-engine/.env, then restart:\n');
  console.log(`BUFFER_ACCOUNT_PUBKEY=${kp.publicKey()}`);
  console.log(`BUFFER_ACCOUNT_SECRET=${kp.secret()}`);
  console.log(
    '\nThe pool still needs funding for the legacy deals that draw on it — mint USDC to\n' +
    'the public key above, at least the sum of their remaining bufferAmount.',
  );
  process.exit(0);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
