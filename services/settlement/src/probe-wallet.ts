import 'dotenv/config';
import { provisionUserWallet } from './user-wallet.js';

async function main() {
  const w = await provisionUserWallet();
  console.log('wallet:', w.publicKey);
  const r: any = await fetch(
    'https://horizon-testnet.stellar.org/accounts/' + w.publicKey,
  ).then((x) => x.json());
  console.log('signers:', JSON.stringify(r.signers, null, 2));
  console.log('thresholds:', JSON.stringify(r.thresholds));
  console.log('balances:', r.balances.map((b: any) => b.asset_code || 'XLM'));
}

main().catch((e) => {
  console.error('PROBE FAILED:', e?.response?.data?.extras?.result_codes ?? e);
  process.exit(1);
});
