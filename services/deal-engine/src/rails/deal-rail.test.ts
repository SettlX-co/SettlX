// Over HTTP, with the function the deposit route answers from (server.ts itself starts the engine when it is loaded, so
// its handler is not run here): whatever a request names, a USD deal is never funded on Bitcoin and a BTC deal never on a
// USD rail. One Bitcoin rail and two USD rails run, read from the environment as the engine reads it.
import Fastify from 'fastify';
import { dealDepositRail, pickRail } from './deal-rail';
import { availableRails, runningRails } from './runtime';

const ENV = {
  RAILS_BITCOIN_NETWORK: 'bitcoin-regtest', RAILS_BITCOIN_ESPLORA_URLS: 'http://127.0.0.1:3002',
  RAILS_BITCOIN_DEPOSIT_SEED: '11'.repeat(32), RAILS_BITCOIN_TREASURY_KEY: '22'.repeat(32), SECUREX_BTC_TOKEN: '0x' + 'b7'.repeat(20),
  RAILS_SEPOLIA_KEY: '0x' + '11'.repeat(32), RAILS_SEPOLIA_RPC: 'http://127.0.0.1:1',
  RAILS_SEPOLIA_ESCROW: '0x' + '22'.repeat(20), RAILS_SEPOLIA_PAYOUT: '0x' + '33'.repeat(20), RAILS_SEPOLIA_TOKEN: '0x' + '44'.repeat(20),
};
const saved = { ...process.env };
beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_') || k.startsWith('SECUREX_')) delete process.env[k];
  Object.assign(process.env, ENV);
});
afterAll(() => { process.env = saved; });

const DEALS: Record<string, any> = {
  btc: { privacy: 'PUBLIC', rail: 'CRYPTO', currency: 'BTC', chain: 'bitcoin-regtest' },
  usd: { privacy: 'PUBLIC', rail: 'CRYPTO', currency: null, chain: 'ethereum-sepolia' },
  secure: { privacy: 'SECURE', rail: 'CRYPTO', currency: null, chain: null },
  // Rows no route writes: the currency decides, not the chain.
  usdOnBitcoin: { privacy: 'PUBLIC', rail: 'CRYPTO', currency: null, chain: 'bitcoin-regtest' },
  btcOnSepolia: { privacy: 'PUBLIC', rail: 'CRYPTO', currency: 'BTC', chain: 'ethereum-sepolia' },
};
const ask = async (deal: string, network?: unknown) => {
  const app = Fastify();
  app.post('/v1/deals/:id/securex/deposits', async (req, reply) => {
    const r = dealDepositRail(DEALS[(req.params as any).id], (req.body as any)?.network);
    return 'network' in r ? reply.code(201).send(r) : reply.code(409).send(r);
  });
  const res = await app.inject({ method: 'POST', url: `/v1/deals/${deal}/securex/deposits`, payload: { network } });
  await app.close();
  return [res.statusCode, res.json().network ?? res.json().code];
};

it('a BTC deal is funded on its Bitcoin network, asked or not, and refused every USD rail', async () => {
  expect(runningRails()).toEqual(['ethereum-sepolia', 'bitcoin-regtest']);
  expect(await ask('btc')).toEqual([201, 'bitcoin-regtest']);
  expect(await ask('btc', 'bitcoin-regtest')).toEqual([201, 'bitcoin-regtest']);
  for (const n of ['ethereum-sepolia', 'stellar-testnet', 'bitcoin-testnet']) expect(await ask('btc', n)).toEqual([409, 'DEPOSIT_WRONG_CHAIN']);
  expect(await ask('btcOnSepolia')).toEqual([409, 'RAIL_UNAVAILABLE']);
  delete process.env.RAILS_BITCOIN_NETWORK;
  expect(await ask('btc')).toEqual([409, 'RAIL_UNAVAILABLE']); // never the first USD rail instead
});

it('a USD deal is never funded on Bitcoin, public or secure, named or by default', async () => {
  expect(await ask('usd')).toEqual([201, 'ethereum-sepolia']);
  expect(await ask('usd', 'bitcoin-regtest')).toEqual([409, 'DEPOSIT_WRONG_CHAIN']);
  expect(await ask('secure')).toEqual([201, 'ethereum-sepolia']);
  expect(await ask('secure', 'bitcoin-regtest')).toEqual([409, 'RAIL_UNAVAILABLE']);
  expect(await ask('usdOnBitcoin')).toEqual([409, 'RAIL_UNAVAILABLE']);
  expect(await ask('usdOnBitcoin', 'bitcoin-regtest')).toEqual([409, 'RAIL_UNAVAILABLE']);
});

it('an account, a withdrawal and a loan repayment pick among the USD rails only', () => {
  expect(pickRail('bitcoin-regtest', availableRails())).toBeNull();
  expect(pickRail(undefined, availableRails())).toBe('ethereum-sepolia');
});
