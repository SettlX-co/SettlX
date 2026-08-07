import 'dotenv/config';
import { keys, hashPassword } from './crypto';
import { randomUUID } from 'node:crypto';
import { DealRepository } from './deal.repository';
import { upsertProfile } from './controller.service';

const repo = new DealRepository();

// Field controllers with distinct home ports so the ranking is visible in demos.
const SEED = [
  {
    email: 'controle.dakar@demo.settlx', password: 'demo1234',
    name: 'Amadou Diallo — Contrôle Dakar', country: 'SN',
    homePorts: ['SNDKR'], zones: ['SN', 'GM', 'ML'], productTypes: ['AGRI', 'TEXTILE'],
    rating: '4.80', trustScore: 92, missionFee: '150',
  },
  {
    email: 'controle.mangalore@demo.settlx', password: 'demo1234',
    name: 'Priya Shetty — NM Inspections', country: 'IN',
    homePorts: ['INNML', 'INMAA'], zones: ['IN'], productTypes: ['AGRI', 'CHEMICALS'],
    rating: '4.50', trustScore: 85, missionFee: '120',
  },
  {
    email: 'controle.lehavre@demo.settlx', password: 'demo1234',
    name: 'Marc Lefèvre — Havre Surveys', country: 'FR',
    homePorts: ['FRLEH'], zones: ['FR', 'BE'], productTypes: ['MACHINERY', 'METALS'],
    rating: '4.20', trustScore: 78, missionFee: '200',
  },
];

async function main() {
  for (const s of SEED) {
    const existing = await repo.findCustomerByEmail(s.email);
    if (existing) {
      console.log(`skip  ${s.email} (exists)`);
      await upsertProfile({
        userId: existing.userId,
        homePorts: s.homePorts, zones: s.zones, productTypes: s.productTypes,
        rating: s.rating, trustScore: s.trustScore, missionFee: s.missionFee,
      });
      continue;
    }
    const userId = randomUUID();
    const publicKey = await repo.provisionWalletForUser(userId); // on-chain wallet + trustlines
    await repo.createContact({ userId, name: s.name, role: 'INSPECTOR', publicKey, country: s.country });
    const passwordHash = await hashPassword(keys(), s.password);
    await repo.createCustomer({
      email: s.email, passwordHash, userId, party: 'INSPECTOR', displayName: s.name,
    });
    await upsertProfile({
      userId,
      homePorts: s.homePorts, zones: s.zones, productTypes: s.productTypes,
      rating: s.rating, trustScore: s.trustScore, missionFee: s.missionFee,
    });
    console.log(`seed  ${s.email} -> ${s.name} · ${publicKey.slice(0, 6)}…  ok`);
  }
  console.log('controllers seed complete.');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
