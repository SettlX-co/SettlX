import 'dotenv/config';
import { mintToAccount, sacFor } from './soroban-escrow.js';

const to = process.argv[2];
const amount = process.argv[3] ?? '50.0000000';
const code = (process.argv[4] ?? 'USDC') as 'USDC' | 'EURC';

async function main() {
  if (!to) throw new Error('usage: tsx src/mint-once.ts <G...address> [amount] [USDC|EURC]');
  const tx = await mintToAccount(sacFor(code), to, amount);
  console.log(`minted ${amount} ${code} to ${to}`);
  console.log('tx:', tx);
}

main().catch((e) => {
  console.error('MINT FAILED:', e?.response?.data?.extras?.result_codes ?? e?.message ?? e);
  process.exit(1);
});
