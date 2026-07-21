import 'dotenv/config';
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

// Rate: USDC per EURC. 1 EURC -> 1.10 USDC.
const RATE = Number(process.env.FX_RATE_USDC_PER_EURC ?? '1.10');

const issuerKp = () => Keypair.fromSecret(req('ISSUER_SECRET'));
const makerKp  = () => Keypair.fromSecret(req('MAKER_SECRET'));
const feeKp    = () => Keypair.fromSecret(req('FEE_ACCOUNT_SECRET'));

function assets() {
  const issuer = req('ASSET_ISSUER_PUBKEY');
  return {
    usdc: new Asset('USDC', issuer),
    eurc: new Asset('EURC', issuer),
  };
}

async function submit(builderKp: Keypair, ops: Parameters<TransactionBuilder['addOperation']>[0][]) {
  const acc = await server.loadAccount(builderKp.publicKey());
  let b = new TransactionBuilder(acc, { fee: BASE_FEE, networkPassphrase: PASSPHRASE });
  for (const op of ops) b = b.addOperation(op);
  const tx = b.setTimeout(120).build();
  tx.sign(builderKp);
  const res = await server.submitTransaction(tx);
  return res.hash;
}

async function hasTrustline(account: string, asset: Asset): Promise<boolean> {
  const acc = await server.loadAccount(account);
  return acc.balances.some(
    (b: any) => b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer(),
  );
}

async function ensureTrust(kp: Keypair, asset: Asset) {
  if (await hasTrustline(kp.publicKey(), asset)) {
    console.log(`  trustline ${asset.getCode()} already present for ${kp.publicKey().slice(0, 8)}…`);
    return;
  }
  const h = await submit(kp, [Operation.changeTrust({ asset })]);
  console.log(`  ✅ trustline ${asset.getCode()} for ${kp.publicKey().slice(0, 8)}… (${h})`);
}

function assetFromHorizon(a: any): Asset {
  return a.asset_type === 'native'
    ? Asset.native()
    : new Asset(a.asset_code, a.asset_issuer);
}

/**
 * Cancel ALL of the maker's existing offers so re-runs don't stack duplicates
 * (manageSellOffer with offerId '0' always CREATES; deleting first keeps the
 * book clean and frees selling-liability headroom).
 */
async function cancelAllOffers(kp: Keypair) {
  const res: any = await server.offers().forAccount(kp.publicKey()).limit(200).call();
  const offers = res.records ?? [];
  if (offers.length === 0) {
    console.log('  no existing offers to cancel');
    return;
  }
  const ops = offers.map((o: any) =>
    Operation.manageSellOffer({
      selling: assetFromHorizon(o.selling),
      buying: assetFromHorizon(o.buying),
      amount: '0',           // 0 = delete
      price: o.price,
      offerId: String(o.id),
    }),
  );
  for (let i = 0; i < ops.length; i += 20) {
    await submit(kp, ops.slice(i, i + 20));
  }
  console.log(`  ✅ cancelled ${offers.length} existing offer(s)`);
}

async function nativeBalance(account: string): Promise<number> {
  const acc = await server.loadAccount(account);
  const n = acc.balances.find((b: any) => b.asset_type === 'native');
  return Number(n?.balance ?? '0');
}

async function usdcBalance(account: string, usdc: Asset): Promise<number> {
  const acc = await server.loadAccount(account);
  const b = acc.balances.find(
    (x: any) => x.asset_code === 'USDC' && x.asset_issuer === usdc.getIssuer(),
  );
  return Number(b?.balance ?? '0');
}

async function main() {
  const { usdc, eurc } = assets();
  const maker = makerKp();
  const fee = feeKp();
  const issuer = issuerKp();

  console.log('=== Maker trustlines (USDC + EURC) ===');
  await ensureTrust(maker, usdc);
  await ensureTrust(maker, eurc);

  console.log('=== Fee account trustline (EURC) ===');
  await ensureTrust(fee, eurc);

  console.log('=== Cancel maker existing offers (clean re-run) ===');
  await cancelAllOffers(maker);

  console.log('=== Ensure maker USDC liquidity ===');
  // Only mint if the maker is short; avoids piling up balance/liabilities on
  // every re-run. Target ~1,000,000 USDC of inventory.
  const targetUsdc = Number(process.env.MAKER_USDC_SEED ?? '1000000');
  const haveUsdc = await usdcBalance(maker.publicKey(), usdc);
  if (haveUsdc < targetUsdc) {
    const topUp = (targetUsdc - haveUsdc).toFixed(7);
    const h1 = await submit(issuer, [
      Operation.payment({ destination: maker.publicKey(), asset: usdc, amount: topUp }),
    ]);
    console.log(`  ✅ minted ${topUp} USDC to maker (have ${haveUsdc} -> ${targetUsdc}) (${h1})`);
  } else {
    console.log(`  maker already holds ${haveUsdc} USDC (>= ${targetUsdc}) — no mint needed`);
  }

  console.log('=== Maker standing offer: sell USDC, buy EURC ===');
  // Buyer does strict-receive: send EURC, receive USDC. They consume an offer
  // that SELLS USDC for EURC. Price on a sell offer = units of buying asset
  // (EURC) per 1 unit of selling asset (USDC). 1.10 USDC per EURC => 1 USDC
  // costs (1/1.10) EURC.
  const price = (1 / RATE).toFixed(7); // EURC per USDC
  const offerAmount = process.env.MAKER_OFFER_USDC ?? '500000'; // USDC offered
  const h2 = await submit(maker, [
    Operation.manageSellOffer({
      selling: usdc,
      buying: eurc,
      amount: offerAmount,
      price, // EURC per USDC
      offerId: '0',
    }),
  ]);
  console.log(`  ✅ posted offer: sell ${offerAmount} USDC @ ${price} EURC/USDC (rate ${RATE} USDC/EURC) (${h2})`);

  console.log('=== Maker XLM offers (sell XLM for USDC/EURC, for treasury sweeps) ===');
  // Smaller depth: sweeps move tiny amounts. 2000 + 2000 = 4000 XLM committed,
  // comfortably under the maker's ~10k (after reserves).
  const makerXlm = await nativeBalance(maker.publicKey());
  console.log(`  maker XLM balance: ${makerXlm}`);

  const xlmForUsdc = await submit(maker, [
    Operation.manageSellOffer({
      selling: Asset.native(),
      buying: usdc,
      amount: '2000',     // depth for USDC->XLM sweeps
      price: '1',         // 1 USDC per XLM
      offerId: '0',
    }),
  ]);
  console.log(`  ✅ offer: sell 2000 XLM @ 1 USDC/XLM (${xlmForUsdc})`);

  const xlmForEurc = await submit(maker, [
    Operation.manageSellOffer({
      selling: Asset.native(),
      buying: eurc,
      amount: '2000',     // depth for EURC->XLM sweeps
      price: '1.1',       // 1.1 EURC per XLM (consistent with 1.10 USDC/EURC)
      offerId: '0',
    }),
  ]);
  console.log(`  ✅ offer: sell 2000 XLM @ 1.1 EURC/XLM (${xlmForEurc})`);

  console.log('\n✅ FX bootstrap complete.');
}

main().catch((e) => {
  const codes = e?.response?.data?.extras?.result_codes;
  console.error('\n❌ FX BOOTSTRAP FAILED:', codes ?? e?.message ?? e);
  process.exit(1);
});
