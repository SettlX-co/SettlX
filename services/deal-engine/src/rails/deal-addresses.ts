import { isBtcDeal } from '../modes-guards';

/** An open deal key, as far as its balance goes (repo.openSecurexDealKeys). */
export interface DealAddressKey { public_key_jwk: unknown; rail?: string | null; currency?: string | null; chain?: string | null }

type BalanceOf = (address: string) => Promise<bigint>;

/**
 * What sits on the open deal addresses (the bridge map, server.ts): each read in its deal's token, the USD mirror's and
 * mBTC's added apart. A BTC deal's address that cannot be read (its rail off, its token not answering) is counted in
 * `btcUnread`, so a zero is never taken for an empty address.
 */
export async function onDealAddresses(keys: DealAddressKey[], d: {
  addressOf(jwk: unknown): string | null;
  usd: BalanceOf;
  /** The mBTC balances, for a deal on this network; null while no rail of it runs here. */
  btc(chain: string | null): BalanceOf | null;
}): Promise<{ usd: bigint; btc: bigint; btcUnread: number }> {
  let usd = 0n; let btc = 0n; let btcUnread = 0;
  for (const k of keys) {
    const address = d.addressOf(k.public_key_jwk);
    if (!address) continue;
    if (!isBtcDeal(k)) { usd += await d.usd(address); continue; }
    try {
      const read = d.btc(k.chain ?? null);
      if (read) btc += await read(address); else btcUnread++;
    } catch { btcUnread++; }
  }
  return { usd, btc, btcUnread };
}
