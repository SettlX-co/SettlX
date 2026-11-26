import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { DealRepository } from './deal.repository';

const repo = new DealRepository();

// Counterparties matching the deck's trade corridors. productTypes uses the
// same codes as deals.product_type — set here so the buyer's category-first
// seller picker has something real to filter on for the demo sellers.
const SEED = [
  { name: 'Casa Cashew Exporters (Senegal)', role: 'SELLER', country: 'SN', productTypes: ['AGRI'] },
  { name: 'Mangalore Nut Importers (India)',  role: 'BUYER',  country: 'IN', productTypes: [] as string[] },
  { name: 'Forges de l’Atlantique (France)',  role: 'SELLER', country: 'FR', productTypes: ['METALS', 'MACHINERY'] },
  { name: 'Midwest Heavy Equipment (USA)',    role: 'BUYER',  country: 'US', productTypes: [] as string[] },
];

async function main() {
  for (const c of SEED) {
    // The seed's own contact: never an invitee who happens to bear the name (names are not unique).
    const existing = await repo.findSeedContact(c.name, c.role);
    if (existing) {
      // Re-running the seed after adding productTypes shouldn't require a
      // manual admin edit for accounts that already exist.
      if (c.productTypes.length > 0) {
        await repo.setContactProductTypes(existing.userId, c.productTypes);
        console.log(`update ${c.name} (exists, userId ${existing.userId}) -> productTypes ${JSON.stringify(c.productTypes)}`);
      } else {
        console.log(`skip  ${c.name} (exists, userId ${existing.userId})`);
      }
      continue;
    }
    const userId = randomUUID();
    const publicKey = await repo.provisionWalletForUser(userId); // provisions wallet + trustlines
    const created = await repo.createContact({
      userId, name: c.name, role: c.role, publicKey, country: c.country, productTypes: c.productTypes,
    });
    console.log(`seed  ${c.name} -> userId ${userId} · ${publicKey.slice(0, 6)}…  ${created ? 'ok' : 'conflict-skip'}`);
  }
  console.log('contacts seed complete.');
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
