import 'dotenv/config';
import { keys, hashPassword } from './crypto';
import { DealRepository } from './deal.repository';

const repo = new DealRepository();

// Maps a demo login to a seeded contact (by name) and a party.
const SEED = [
  { email: 'buyer@demo.settlx',  password: 'demo1234', party: 'BUYER',  contactName: 'Mangalore Nut Importers (India)', displayName: 'Demo Buyer' },
  { email: 'seller@demo.settlx', password: 'demo1234', party: 'SELLER', contactName: 'Casa Cashew Exporters (Senegal)', displayName: 'Demo Seller' },
  { email: 'seller.fr@demo.settlx', password: 'demo1234', party: 'SELLER', contactName: "Forges de l’Atlantique (France)", displayName: 'Demo Seller FR' },
  { email: 'buyer.us@demo.settlx',  password: 'demo1234', party: 'BUYER',  contactName: 'Midwest Heavy Equipment (USA)', displayName: 'Demo Buyer US' },
];

async function main() {
  for (const s of SEED) {
    const existing = await repo.findCustomerByEmail(s.email);
    if (existing) { console.log(`skip  ${s.email} (exists)`); continue; }
    // The seeded contact, never an invitee who happens to bear the name (names are not unique).
    const contact = await repo.findSeedContact(s.contactName, s.party);
    if (!contact) { console.log(`MISS  ${s.email}: contact "${s.contactName}" not found — run seed-contacts first`); continue; }
    const passwordHash = await hashPassword(keys(), s.password);
    // The demo users are secure, crypto (platform modes): the simulation's
    // scenarios make secure deals between them, and a new account would
    // otherwise be public.
    const c = await repo.createCustomer({
      email: s.email, passwordHash, userId: contact.userId, party: s.party, displayName: s.displayName,
      mode: 'SECURE', rails: 'CRYPTO',
    });
    console.log(`seed  ${s.email} -> ${s.party} · userId ${contact.userId}  ${c ? 'ok' : 'conflict-skip'}`);
  }
  console.log('customers seed complete.');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
