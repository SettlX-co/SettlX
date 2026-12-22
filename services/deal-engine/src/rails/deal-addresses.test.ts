import { onDealAddresses, type DealAddressKey } from './deal-addresses';

const NET = 'bitcoin-regtest';
const key = (address: string | null, over: Partial<DealAddressKey> = {}): DealAddressKey => ({ public_key_jwk: address, rail: 'CRYPTO', currency: null, chain: 'ethereum-sepolia', ...over });
const btc = (address: string, chain: string | null = NET) => key(address, { currency: 'BTC', chain });

describe('what sits on the open deal addresses, per mirror', () => {
  const read: string[] = [];
  const reader = (what: string, amounts: Record<string, bigint>) => async (a: string) => { read.push(`${what}:${a}`); return amounts[a] ?? 0n; };
  const totals = (keys: DealAddressKey[], over: Partial<Parameters<typeof onDealAddresses>[1]> = {}) => onDealAddresses(keys, {
    addressOf: (jwk) => jwk as string | null,
    usd: reader('usd', { a: 5n, b: 7n, x: 1_000n }),
    btc: (chain) => (chain === NET ? reader('mbtc', { x: 20n, y: 3n, a: 9_999n }) : null),
    ...over,
  });
  beforeEach(() => { read.length = 0; });

  it("adds a USD deal's address in the USD mirror and a BTC deal's in mBTC, apart, each read in its own token only", async () => {
    expect(await totals([key('a'), btc('x'), key('b', { rail: null }), btc('y'), key(null), key('f', { rail: 'FIAT', currency: 'EUR' })]))
      .toEqual({ usd: 12n, btc: 23n, btcUnread: 0 });
    expect(read).toEqual(['usd:a', 'mbtc:x', 'usd:b', 'mbtc:y', 'usd:f']);
  });

  it('counts the BTC addresses it could not read (their rail off, the token not answering), never as dollars or as nothing', async () => {
    expect(await totals([key('a'), btc('x', 'bitcoin-testnet'), btc('y', null)])).toEqual({ usd: 5n, btc: 0n, btcUnread: 2 });
    expect(await totals([key('a'), btc('x')], { btc: () => async () => { throw new Error('rpc down'); } })).toEqual({ usd: 5n, btc: 0n, btcUnread: 1 });
  });

  it('a USD read that fails still fails the whole figure, as before', async () => {
    await expect(totals([key('a')], { usd: async () => { throw new Error('rpc down'); } })).rejects.toThrow('rpc down');
  });
});
