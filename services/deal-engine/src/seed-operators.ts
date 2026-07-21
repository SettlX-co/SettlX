import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { DealRepository } from './deal.repository';

async function main() {
  const repo = new DealRepository();
  const seed = [
    { email: 'settlx@settlx.co',  institution: 'SETTLX',  name: 'SettlX Operator',  pw: process.env.SEED_SETTLX_PW  ?? 'changeme-settlx' },
    { email: 'delubac@settlx.co', institution: 'DELUBAC', name: 'Delubac Operator', pw: process.env.SEED_DELUBAC_PW ?? 'changeme-delubac' },
  ];
  for (const s of seed) {
    const existing = await repo.findOperatorByEmail(s.email);
    if (existing) { console.log(`exists: ${s.email}`); continue; }
    const hash = await bcrypt.hash(s.pw, 10);
    await repo.createOperator(s.email, hash, s.institution, s.name);
    console.log(`created: ${s.email} (${s.institution}) — password: ${s.pw}`);
  }
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
