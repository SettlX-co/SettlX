/**
 * What a Bitcoin address of each network looks like, to catch a slip while it
 * is typed: an address cut short, or one of another Bitcoin network (they look
 * alike). A hint only: the server checks the address for real.
 */

/** How the addresses of each network start: bech32, then base58. The two test networks share the base58 ones. */
const STARTS: Record<string, { hrp: string; base58: string[] }> = {
  bitcoin: { hrp: 'bc1', base58: ['1', '3'] },
  'bitcoin-testnet': { hrp: 'tb1', base58: ['m', 'n', '2'] },
  'bitcoin-regtest': { hrp: 'bcrt1', base58: ['m', 'n', '2'] },
};

/** What an address of `network` starts with, to tell someone what to look for. */
export function btcAddressStarts(network: string): string[] {
  const s = STARTS[network];
  return s ? [s.hrp, ...s.base58] : [];
}

/**
 * What is wrong with `address` for `network`, or null when it has the shape of
 * one: SHAPE when it is no Bitcoin address, NETWORK when it is one of another
 * Bitcoin network.
 */
export function btcAddressProblem(network: string, address: string): 'SHAPE' | 'NETWORK' | null {
  const a = address.trim();
  const lower = a.toLowerCase();
  const own = STARTS[network];
  const bech32 = Object.values(STARTS).find((s) => lower.startsWith(s.hrp));
  if (bech32) {
    // All lower case or all upper case, and the length of a key (20 bytes) or of a script or Taproot output (32).
    const data = lower.slice(bech32.hrp.length);
    if ((a !== lower && a !== a.toUpperCase()) || !/^[02-9ac-hj-np-z]+$/.test(data) || ![39, 59].includes(data.length)) return 'SHAPE';
    return own?.hrp === bech32.hrp ? null : 'NETWORK';
  }
  if (!/^[123mn][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(a)) return 'SHAPE';
  return own?.base58.includes(a[0]) ? null : 'NETWORK';
}
