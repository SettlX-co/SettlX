import 'dotenv/config';
import { keys, hashPassword } from './crypto';
import { DealRepository } from './deal.repository';

// These two accounts ARE the 2-of-3 release quorum. A default password here is
// not a convenience — it is a full settlement-authority bypass for anyone who
// can read this file, so there is deliberately no fallback value.
function requiredPassword(varName: string): string {
  const pw = process.env[varName];
  if (!pw || pw.length < 12) {
    throw new Error(
      `${varName} must be set to a strong password (12+ chars) before seeding operators. ` +
      `Generate one with: openssl rand -base64 24`,
    );
  }
  return pw;
}

async function main() {
  const repo = new DealRepository();
  const seed = [
    { email: 'settlx@settlx.co',  institution: 'SETTLX',  name: 'SettlX Operator',  pw: requiredPassword('SEED_SETTLX_PW') },
    { email: 'delubac@settlx.co', institution: 'DELUBAC', name: 'Delubac Operator', pw: requiredPassword('SEED_DELUBAC_PW') },
  ];
  for (const s of seed) {
    const existing = await repo.findOperatorByEmail(s.email);
    if (existing) { console.log(`exists: ${s.email}`); continue; }
    const hash = await hashPassword(keys(), s.pw);
    await repo.createOperator(s.email, hash, s.institution, s.name);
    // The password is never logged — it comes from the environment, and the
    // operator who set it already has it.
    console.log(`created: ${s.email} (${s.institution})`);
  }
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
