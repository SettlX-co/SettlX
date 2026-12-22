import { deploy, down, up } from './bitcoin/e2e-stack';
import type { ScenarioName } from './bitcoin/e2e-scenarios';

/**
 * The Bitcoin rail end to end, on this machine: a real bitcoind on regtest, a real Esplora API, the SecureX contracts
 * and the engine of this working copy, through its routes. Nothing leaves 127.0.0.1.
 *
 *   npm run e2e:bitcoin -- up                bring up what is kept between runs (bitcoind, Esplora, the SecureX node)
 *   npm run e2e:bitcoin                      every scenario
 *   npm run e2e:bitcoin -- crash reorg       those only
 *   npm run e2e:bitcoin -- down              remove the two Bitcoin containers
 *
 *   deposit    paid, credited at one confirmation, minted once in mBTC, swept
 *   deal       a public BTC deal paid in two milestones and its fund returned, a USD deal beside it untouched
 *   cancel     a part-funded deal cancelled, its deposit returned
 *   reorg      a block invalidated before the credit, after it, and after a payout
 *   crash      the engine killed between signing and broadcasting, and between the broadcast and its record
 *   explorer   the Esplora API gone in the middle of a pass
 *   outputs    a treasury in many small outputs: within the platform's allowance, beyond it, and once a larger one comes
 *   closing    a deposit opened as its buyer's address closes
 *   hybrid     a deal signed with ECDSA and ML-DSA-65
 *
 * What it needs and every variable it reads: e2e/README.md. Exits non-zero on any failed check.
 */
const NAMES: ScenarioName[] = ['deposit', 'deal', 'cancel', 'reorg', 'crash', 'explorer', 'outputs', 'closing', 'hybrid'];

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args[0] === 'down') { down(); return 0; }
  const unknown = args.filter((a) => a !== 'up' && a !== 'all' && !NAMES.includes(a as ScenarioName));
  if (unknown.length) { console.error(`unknown: ${unknown.join(', ')}. One of: up, down, all, ${NAMES.join(', ')}`); return 2; }
  if (args[0] === 'up') { await up(); console.log('up'); return 0; }
  const names = args.length === 0 || args.includes('all') ? NAMES : NAMES.filter((n) => args.includes(n));

  const t0 = Date.now();
  const secs = (t: number) => `${Math.round((Date.now() - t) / 1000)} s`;
  const stack = await deploy();
  const stop = () => { void stack.down().finally(() => process.exit(130)); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    // The scenarios read the engine's database with its keys: its environment, before a module of the engine is loaded.
    for (const k of Object.keys(process.env)) if (/^(RAILS|SECUREX)_/.test(k)) delete process.env[k];
    Object.assign(process.env, stack.env);
    const s = await import('./bitcoin/e2e-scenarios.js');
    await s.seedOperator();
    await stack.engine.start();
    console.log(`the stack is up in ${secs(t0)}`);
    const lines: string[] = [];
    for (const name of names) {
      const t = Date.now();
      console.log(`\n== ${name} ==`);
      const ok = await s.runScenario(name, stack);
      lines.push(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(9)} ${secs(t)}`);
      console.log(lines[lines.length - 1]);
    }
    await s.closeDb();
    console.log(`\n${lines.join('\n')}\n${s.failed() ? `FAIL: ${s.failed()} check(s)` : 'PASS'} in ${secs(t0)}`);
    return s.failed() ? 1 : 0;
  } finally {
    await stack.down();
  }
}

main().then((code) => process.exit(code), (e) => { console.error('ERROR', e); process.exit(1); });
