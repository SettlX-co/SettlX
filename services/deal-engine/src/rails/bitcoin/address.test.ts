import { validateBitcoinAddress, bitcoinAddressParams } from './address';

/** Published vectors: BIP-173 and BIP-350 (bech32 and bech32m), the usual base58 examples, and a regtest address. */
const MAIN = {
  p2wpkh: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
  p2wsh: 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3',
  p2tr: 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0',
  p2pkh: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2',
  p2sh: '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy',
};
const TEST = {
  p2wpkh: 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx',
  p2wsh: 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7',
  p2pkh: 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn',
  p2sh: '2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc',
};
const REGTEST = { p2wpkh: 'bcrt1q6rhpng9evdsfnn833a4f4vej0asu6dk5srld6x' };

describe('validateBitcoinAddress', () => {
  it('accepts every standard payee type on the network it belongs to', () => {
    for (const a of Object.values(MAIN)) expect(validateBitcoinAddress('bitcoin', a)).toBeNull();
    for (const a of Object.values(TEST)) expect(validateBitcoinAddress('bitcoin-testnet', a)).toBeNull();
    expect(validateBitcoinAddress('bitcoin-regtest', REGTEST.p2wpkh)).toBeNull();
  });

  it('accepts an all-uppercase bech32 address, which BIP-173 allows, and refuses a mixed-case one', () => {
    expect(validateBitcoinAddress('bitcoin', MAIN.p2wpkh.toUpperCase())).toBeNull();
    const mixed = MAIN.p2wpkh.slice(0, -2) + 'T4';
    expect(validateBitcoinAddress('bitcoin', mixed)).toMatch(/mixed|case/i);
  });

  it('refuses a mainnet address on a test network and the reverse, naming both', () => {
    expect(validateBitcoinAddress('bitcoin-testnet', MAIN.p2wpkh)).toMatch(/Bitcoin address.*not.*Bitcoin Testnet/i);
    expect(validateBitcoinAddress('bitcoin-regtest', MAIN.p2tr)).toMatch(/Bitcoin address.*not.*Bitcoin Regtest/i);
    expect(validateBitcoinAddress('bitcoin', TEST.p2wpkh)).toMatch(/Bitcoin Testnet3 address.*not.*Bitcoin\b/i);
    expect(validateBitcoinAddress('bitcoin', REGTEST.p2wpkh)).toMatch(/Bitcoin Regtest address/i);
    // testnet and regtest do not share a bech32 prefix
    expect(validateBitcoinAddress('bitcoin-regtest', TEST.p2wpkh)).toMatch(/Bitcoin Testnet3 address/i);
    expect(validateBitcoinAddress('bitcoin-testnet', REGTEST.p2wpkh)).toMatch(/Bitcoin Regtest address/i);
  });

  it('refuses a base58 address of the other kind of network (the version byte)', () => {
    expect(validateBitcoinAddress('bitcoin', TEST.p2pkh)).toMatch(/test network|testnet/i);
    expect(validateBitcoinAddress('bitcoin', TEST.p2sh)).toMatch(/test network|testnet/i);
    expect(validateBitcoinAddress('bitcoin-testnet', MAIN.p2pkh)).toMatch(/mainnet|Bitcoin address/i);
    expect(validateBitcoinAddress('bitcoin-regtest', MAIN.p2sh)).toMatch(/mainnet|Bitcoin address/i);
  });

  it('accepts base58 test addresses on testnet and regtest alike (they share version bytes)', () => {
    expect(validateBitcoinAddress('bitcoin-regtest', TEST.p2pkh)).toBeNull();
    expect(validateBitcoinAddress('bitcoin-regtest', TEST.p2sh)).toBeNull();
  });

  it('refuses a bad checksum in bech32, bech32m and base58', () => {
    const flip = (s: string) => s.slice(0, -1) + (s.endsWith('q') ? 'p' : 'q');
    expect(validateBitcoinAddress('bitcoin', flip(MAIN.p2wpkh))).toMatch(/checksum/i);
    expect(validateBitcoinAddress('bitcoin', flip(MAIN.p2tr))).toMatch(/checksum/i);
    expect(validateBitcoinAddress('bitcoin', MAIN.p2pkh.slice(0, -1) + '3')).toMatch(/checksum/i);
  });

  it('refuses the wrong encoding for the witness version (BIP-350)', () => {
    // a version 1 program with a bech32 (not bech32m) checksum
    expect(validateBitcoinAddress('bitcoin', 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqh2y7hd')).toMatch(/checksum|encoding|bech32m/i);
    // a version 0 program with a bech32m checksum
    expect(validateBitcoinAddress('bitcoin', 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kemeawh')).toMatch(/checksum|encoding|bech32/i);
  });

  it('refuses witness versions and programs that are not a standard payee', () => {
    expect(validateBitcoinAddress('bitcoin', 'bc1sw50qgdz25j')).toMatch(/witness|version|not a/i);
    // the pay-to-anchor output is anyone-can-spend: never a payee
    expect(validateBitcoinAddress('bitcoin', 'bc1pfeessrawgf')).toMatch(/anchor|not a/i);
  });

  it('refuses empty, blank, padded, oversized and non-string input with a message that says why', () => {
    expect(validateBitcoinAddress('bitcoin', '')).toMatch(/empty|required/i);
    expect(validateBitcoinAddress('bitcoin', '   ')).toMatch(/empty|required|space/i);
    expect(validateBitcoinAddress('bitcoin', ` ${MAIN.p2wpkh}`)).toMatch(/space/i);
    expect(validateBitcoinAddress('bitcoin', `${MAIN.p2wpkh}\n`)).toMatch(/space|whitespace/i);
    expect(validateBitcoinAddress('bitcoin', 'bc1q' + 'q'.repeat(5000))).toMatch(/long/i);
    expect(validateBitcoinAddress('bitcoin', 'x')).toMatch(/short|not a/i);
    expect(validateBitcoinAddress('bitcoin', undefined as unknown as string)).toMatch(/required|string/i);
    expect(validateBitcoinAddress('bitcoin', 42 as unknown as string)).toMatch(/required|string/i);
  });

  it('refuses text that is not an address at all, and one with a character outside base58', () => {
    expect(validateBitcoinAddress('bitcoin', 'not a bitcoin address at all')).not.toBeNull();
    expect(validateBitcoinAddress('bitcoin', '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN0')).toMatch(/base58|character|checksum/i);
    expect(validateBitcoinAddress('bitcoin', 'rpXCfDds782Bd6eK9Hsn15RDnGMtxf752m')).not.toBeNull();
  });

  it('names an unknown network rather than guessing', () => {
    expect(validateBitcoinAddress('litecoin', MAIN.p2wpkh)).toMatch(/not a Bitcoin network/i);
    expect(validateBitcoinAddress('ethereum-sepolia', MAIN.p2wpkh)).toMatch(/not a Bitcoin network/i);
  });
});

describe('bitcoinAddressParams', () => {
  it('has the prefixes of each network and a distinct regtest bech32 prefix', () => {
    expect(bitcoinAddressParams('bitcoin').bech32).toBe('bc');
    expect(bitcoinAddressParams('bitcoin-testnet').bech32).toBe('tb');
    expect(bitcoinAddressParams('bitcoin-regtest').bech32).toBe('bcrt');
    expect(bitcoinAddressParams('bitcoin').pubKeyHash).toBe(0x00);
    expect(bitcoinAddressParams('bitcoin-testnet').pubKeyHash).toBe(0x6f);
    expect(bitcoinAddressParams('bitcoin-regtest').wif).toBe(0xef);
  });
  it('throws for a network that is not Bitcoin', () => {
    expect(() => bitcoinAddressParams('stellar-testnet')).toThrow(/not a Bitcoin network/);
  });
});
