import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { DealRepository } from './deal.repository';

const repo = new DealRepository();

// Counterparties matching the deck's trade corridors.
const SEED = [
  { name: 'Casa Cashew Exporters (Senegal)', role: 'SELLER', country: 'SN' },
  { name: 'Mangalore Nut Importers (India)',  role: 'BUYER',  country: 'IN' },
  { name: 'Forges de l’Atlantique (France)',  role: 'SELLER', country: 'FR' },
  { name: 'Midwest Heavy Equipment (USA)',    role: 'BUYER',  country: 'US' },
];

async function main() {
  for (const c of SEED) {
    const existing = await repo.findContactByName(c.name);
    if (existing) {
      console.log(`skip  ${c.name} (exists, userId ${existing.userId})`);
      continue;
    }
    const userId = randomUUID();
    const publicKey = await repo.provisionWalletForUser(userId); // provisions wallet + trustlines
    const created = await repo.createContact({
      userId, name: c.name, role: c.role, publicKey, country: c.country,
    });
    console.log(`seed  ${c.name} -> userId ${userId} · ${publicKey.slice(0, 6)}…  ${created ? 'ok' : 'conflict-skip'}`);
  }
  console.log('contacts seed complete.');
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
