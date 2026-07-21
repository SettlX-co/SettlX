import 'dotenv/config';
import {
  Keypair, Asset, Operation, TransactionBuilder, Horizon, Networks, BASE_FEE,
} from '@stellar/stellar-sdk';

const HORIZON = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
const PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
const server = new Horizon.Server(HORIZON);

// Sweep policy
const SPONSOR_XLM_FLOOR = Number(process.env.SPONSOR_XLM_FLOOR ?? '5000');   // top up when below
const SPONSOR_XLM_TARGET = Number(process.env.SPONSOR_XLM_TARGET ?? '8000'); // top up to here
const MIN_FEE_BALANCE = Number(process.env.SWEEP_MIN_FEE ?? '1');            // ignore dust
const SLIP_BPS = Number(process.env.SWEEP_SLIPPAGE_BPS ?? '2500'); // 25% — dust liquidation isn't price-sensitive

function req(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var ${k}`);
  return v;
}
function dp7(n: number): string { return n.toFixed(7); }

const feeKp = () => Keypair.fromSecret(req('FEE_ACCOUNT_SECRET'));
const sponsorPub = () => Keypair.fromSecret(req('SPONSOR_SECRET')).publicKey();
function assets() {
  const issuer = req('ASSET_ISSUER_PUBKEY');
  return { usdc: new Asset('USDC', issuer), eurc: new Asset('EURC', issuer) };
}

async function balances(account: string) {
  const acc = await server.loadAccount(account);
  const native = acc.balances.find((b: any) => b.asset_type === 'native');
  const find = (code: string, issuer: string) =>
    acc.balances.find((b: any) => b.asset_code === code && b.asset_issuer === issuer);
  return { acc, native, find };
}

async function submit(signer: Keypair, ops: any[]): Promise<string> {
  const acc = await server.loadAccount(signer.publicKey());
  let b = new TransactionBuilder(acc, { fee: BASE_FEE, networkPassphrase: PASSPHRASE });
  for (const op of ops) b = b.addOperation(op);
  const tx = b.setTimeout(120).build();
  tx.sign(signer);
  return (await server.submitTransaction(tx)).hash;
}

/**
 * Probe a strict-SEND path: spending `sendAmt` of `sendAsset`, how much XLM
 * comes out? Returns the destination XLM amount, or null if no path exists.
 */
async function probeStrictSendToXlm(sendAsset: Asset, sendAmt: number): Promise<number | null> {
  try {
    const res: any = await server
      .strictSendPaths(sendAsset, dp7(sendAmt), [Asset.native()])
      .call();
    const rec = res.records?.[0];
    return rec ? Number(rec.destination_amount) : null;
  } catch {
    return null;
  }
}

async function main() {
  const fee = feeKp();
  const sponsor = sponsorPub();
  const { usdc, eurc } = assets();

  console.log('=== Treasury sweep ===');

  // 1. Check sponsor gas tank.
  const { native: sponsorNative } = await balances(sponsor);
  const sponsorXlm = Number(sponsorNative?.balance ?? '0');
  console.log(`  sponsor XLM: ${sponsorXlm} (floor ${SPONSOR_XLM_FLOOR}, target ${SPONSOR_XLM_TARGET})`);

  if (sponsorXlm >= SPONSOR_XLM_FLOOR) {
    console.log('  ✅ sponsor above floor — no sweep needed.');
    return;
  }

  const needXlm = SPONSOR_XLM_TARGET - sponsorXlm;
  console.log(`  need to acquire ~${dp7(needXlm)} XLM for the sponsor`);

  // 2. Read fee account balances.
  const { find } = await balances(fee.publicKey());
  const usdcBal = Number(find('USDC', usdc.getIssuer())?.balance ?? '0');
  const eurcBal = Number(find('EURC', eurc.getIssuer())?.balance ?? '0');
  console.log(`  fee account: ${usdcBal} USDC, ${eurcBal} EURC`);

  // 3. Liquidate fee balances to XLM (USDC first, then EURC).
  //    Strict-SEND: fix the amount of fee token to spend, take whatever XLM
  //    comes out (with a destMin slippage floor). This is the correct primitive
  //    for "liquidate this balance" and cannot trip op_over_source_max, since
  //    there is no source max to exceed — the source amount is fixed.
  let acquired = 0;
  const swaps: { asset: string; sent: string; minXlm: string; tx: string }[] = [];

  for (const [asset, bal, label] of [[usdc, usdcBal, 'USDC'], [eurc, eurcBal, 'EURC']] as const) {
    if (acquired >= needXlm) break;
    if (bal < MIN_FEE_BALANCE) continue;

    // Spend (almost) the whole balance; leave a hair to avoid precision edges.
    const sendAmt = bal * 0.999;

    // Probe the XLM yield and set a destMin floor with the slippage buffer.
    const yieldXlm = await probeStrictSendToXlm(asset, sendAmt);
    if (yieldXlm == null) { console.log(`  ⚠ no path ${label}->XLM, skipping`); continue; }
    const destMin = yieldXlm * (1 - SLIP_BPS / 10_000);

    const tx = await submit(fee, [
      Operation.pathPaymentStrictSend({
        sendAsset: asset,
        sendAmount: dp7(sendAmt),
        destination: sponsor,        // deliver XLM straight to the sponsor
        destAsset: Asset.native(),
        destMin: dp7(destMin),
        path: [],
      }),
    ]);
    acquired += destMin; // conservative; actual delivered >= destMin
    swaps.push({ asset: label, sent: dp7(sendAmt), minXlm: dp7(destMin), tx });
    console.log(`  ✅ swept ${dp7(sendAmt)} ${label} -> ~${dp7(destMin)}+ XLM to sponsor (${tx})`);
  }

  if (swaps.length === 0) {
    console.log('  ⚠ nothing swept — insufficient fee balances or no SDEX path.');
  }

  // 4. Report final sponsor balance.
  const { native: after } = await balances(sponsor);
  console.log(`\n  sponsor XLM now: ${after?.balance}  (acquired ~${dp7(acquired)}+)`);
  console.log('✅ Treasury sweep complete.');
}

main().catch((e) => {
  console.error('\n❌ TREASURY SWEEP FAILED:', e?.response?.data?.extras?.result_codes ?? e);
  process.exit(1);
});
