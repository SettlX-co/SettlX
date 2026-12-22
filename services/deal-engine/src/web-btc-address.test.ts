import { NETWORK, TEST_NETWORK, p2pkh, p2sh, p2tr, p2wpkh, p2wsh } from '@scure/btc-signer';
import { createHash } from 'node:crypto';
import { validateBitcoinAddress } from './rails/bitcoin/address';
import { loadWeb } from './web-module.fixture';

const { btcAddressProblem, btcAddressStarts } = loadWeb<{
  btcAddressProblem: (network: string, address: string) => 'SHAPE' | 'NETWORK' | null;
  btcAddressStarts: (network: string) => string[];
}>('btc-address.ts');

const PARAMS = { bitcoin: NETWORK, 'bitcoin-testnet': TEST_NETWORK, 'bitcoin-regtest': { ...TEST_NETWORK, bech32: 'bcrt' } };
const NETWORKS = Object.keys(PARAMS) as Array<keyof typeof PARAMS>;
const PUB = Buffer.from('0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798', 'hex');
/** One address of every type a network pays, over a few keys so the base58 prefixes vary (m and n). */
function addressesOf(network: keyof typeof PARAMS): string[] {
  const n = PARAMS[network];
  return [
    p2wpkh(PUB, n).address!, p2wsh(p2pkh(PUB, n), n).address!, p2tr(PUB.subarray(1), undefined, n).address!,
    p2pkh(PUB, n).address!, p2sh(p2pkh(PUB, n), n).address!,
  ];
}

// A hint while typing: the server decides. What it must never do is refuse an address the server takes.
describe('the Bitcoin address hint', () => {
  it.each(NETWORKS)('takes every address of %s the server takes', (network) => {
    for (const a of addressesOf(network)) {
      expect(validateBitcoinAddress(network, a)).toBeNull();
      expect(btcAddressProblem(network, a)).toBeNull();
      expect(btcAddressStarts(network).some((s) => a.startsWith(s))).toBe(true);
    }
    const upper = addressesOf(network)[0].toUpperCase();
    expect(validateBitcoinAddress(network, upper)).toBeNull();
    expect(btcAddressProblem(network, upper)).toBeNull();
  });

  it('says when the address is of another Bitcoin network', () => {
    for (const network of NETWORKS) for (const other of NETWORKS) {
      for (const a of addressesOf(other)) {
        // Testnet and regtest share their base58 addresses.
        if (validateBitcoinAddress(network, a) === null) expect(btcAddressProblem(network, a)).toBeNull();
        else expect(btcAddressProblem(network, a)).toBe('NETWORK');
      }
    }
  });

  it('catches what is no Bitcoin address', () => {
    const tb = addressesOf('bitcoin-testnet')[0];
    const hash = createHash('sha256').update('x').digest('hex');
    for (const bad of ['', 'tb1', tb.slice(0, -1), `${tb}q`, `${tb.slice(0, 10)} ${tb.slice(10)}`, tb.slice(0, 20) + tb.slice(20).toUpperCase(),
      `0x${hash.slice(0, 40)}`, `G${'A'.repeat(55)}`, tb.replace(/.$/, 'b')]) {
      expect(btcAddressProblem('bitcoin-testnet', bad)).toBe('SHAPE');
      expect(validateBitcoinAddress('bitcoin-testnet', bad)).not.toBeNull();
    }
  });
});
