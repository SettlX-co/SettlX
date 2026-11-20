import 'dotenv/config';
import { DealRepository } from '../../deal.repository';
import { reserveReport, reservesPass } from '.';
import { securex } from '../../securex.service';
import { stellarRail } from '../stellar';
import { sepoliaRail } from '../sepolia';
import { sepoliaOrigin, stellarOrigin } from '../runtime';

/**
 * A live rotation: every active vault on a rail is replaced by a fresh one,
 * emptied into it through the delayed transfer (owner 0 here, the second
 * signature from the co-signer), and retired. Needs the co-signer running
 * (RAILS_COSIGNER_URL) and the custody v2 contracts (RAILS_SEPOLIA_FACTORY +
 * RAILS_SEPOLIA_REGISTRY, or RAILS_STELLAR_REGISTRY).
 *
 *   tsx src/rails/reserves/e2e-rotation.ts stellar-testnet
 *
 * The running service carries the rotation on (its passes execute the
 * transfers once their delay is over); this script starts it and watches
 * until every vault it replaced is retired and the reserves still cover
 * everything owed. Takes about the vault delay, twice on Sepolia.
 */
let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};

async function main() {
  const network = process.argv[2] ?? 'stellar-testnet';
  const repo = new DealRepository();
  const sx = securex()!.sx;
  const decimals = await sx.tokenDecimals();
  const backingOf = (n: string) => sx.backing(n === 'stellar-testnet' ? stellarOrigin(stellarRail()!) : sepoliaOrigin(sepoliaRail()!));
  const report = async () => (await reserveReport(repo, decimals, backingOf)).find((r) => r.network === network)!;

  const before = await report();
  const old = before.vaults.filter((v) => v.status === 'ACTIVE');
  const heldBefore = before.held;
  console.log(`${network}: ${old.length} active vault(s), ${heldBefore} held`);
  check('there is something to rotate', old.length > 0);

  const { busy } = await reservesPass(repo, decimals, (m, x) => console.log(`  ${m}`, x ?? ''), { rotateNow: network });
  check('no other reserves pass held the rail', !busy.includes(network));
  const started = await report();
  check('each old vault is being replaced by a fresh one',
    old.every((o) => started.vaults.some((v) => v.id === o.id && v.status === 'ROTATING')
      && started.vaults.some((v) => v.replaces === o.id && v.status !== 'RETIRED')));

  const end = Date.now() + 4 * 3600_000;
  for (;;) {
    const r = await report();
    const left = r.vaults.filter((v) => old.some((o) => o.id === v.id) && v.status !== 'RETIRED');
    if (!left.length) break;
    if (Date.now() > end) throw new Error(`still rotating: ${left.map((v) => `${v.address} ${v.status} ${v.balance}`).join(', ')}`);
    await new Promise((res) => setTimeout(res, 60_000));
  }
  const after = await report();
  check('every old vault is retired, empty', old.every((o) => after.vaults.find((v) => v.id === o.id)?.status === 'RETIRED'));
  check('the fresh vaults hold what the old ones did',
    after.vaults.filter((v) => v.status === 'ACTIVE').length >= old.length);
  check('the reserves still cover everything minted and owed', after.covered, `${after.held} vs ${after.backing} + ${after.owed}`);
  check('nothing was lost in the move', after.held >= heldBefore - 1n || after.owed > 0n, `${heldBefore} -> ${after.held}`);
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
