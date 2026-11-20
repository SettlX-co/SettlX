import { checkDecimals, checkStamp, startRead } from './start';
import { TimedOut } from './timeout';

const never = <T>() => new Promise<T>(() => {});

describe('start-up reads are bounded like every other RPC call', () => {
  test('a network read that never answers fails the start instead of hanging it', async () => {
    await expect(startRead(never<{ chainId: bigint }>(), 'Sepolia getNetwork', 20)).rejects.toBeInstanceOf(TimedOut);
    await expect(startRead(Promise.resolve(5), 'x', 20)).resolves.toBe(5);
  });

  test('a stamped-keys read that never answers fails the start, and pages nothing', async () => {
    const pages: string[] = [];
    await expect(checkStamp('Sepolia factory', () => never(), 'ME', 'COLD', async (t) => { pages.push(t); }, 20))
      .rejects.toThrow(/Sepolia factory stamped keys timed out after 20 ms/);
    expect(pages).toEqual([]);
  });

  test('stamped keys other than this co-signer and its cold key are paged URGENT; matching ones are not', async () => {
    const pages: Array<[string, boolean]> = [];
    const page = async (t: string, u: boolean) => { pages.push([t, u]); };
    await checkStamp('Stellar registry', async () => ['ME', 'COLD'], 'ME', 'COLD', page, 20);
    expect(pages).toEqual([]);
    await checkStamp('Stellar registry', async () => ['OTHER', 'COLD'], 'ME', 'COLD', page, 20);
    expect(pages).toEqual([['Stellar registry stamps cosigner OTHER / cold COLD, this co-signer is ME / cold COLD', true]]);
  });
});

// Review rr2 L3: a wrong *_DECIMALS scales every limit by a power of ten.
describe('the token decimals the limits were converted with must be the chain\'s', () => {
  test('matching decimals pass, as an ERC-20 uint8 (bigint) or a SAC u32 (number)', async () => {
    await expect(checkDecimals('SEPOLIA_TOKEN', 'SEPOLIA_DECIMALS', async () => 6n, 6, 20)).resolves.toBeUndefined();
    await expect(checkDecimals('STELLAR_ASSET_CONTRACT', 'STELLAR_DECIMALS', async () => 7, 7, 20)).resolves.toBeUndefined();
  });

  test('a mismatch fails the start, naming the variable to fix', async () => {
    await expect(checkDecimals('SEPOLIA_TOKEN', 'SEPOLIA_DECIMALS', async () => 6n, 18, 20))
      .rejects.toThrow('SEPOLIA_TOKEN has 6 decimals on chain, but SEPOLIA_DECIMALS is 18: fix SEPOLIA_DECIMALS');
    await expect(checkDecimals('STELLAR_ASSET_CONTRACT', 'STELLAR_DECIMALS', async () => 7, 6, 20)).rejects.toThrow(/STELLAR_DECIMALS is 6/);
    await expect(checkDecimals('STELLAR_ASSET_CONTRACT', 'STELLAR_DECIMALS', async () => 'seven', 7, 20)).rejects.toThrow(/has seven decimals/);
  });

  test('a decimals read that fails or never answers fails the start', async () => {
    await expect(checkDecimals('SEPOLIA_TOKEN', 'SEPOLIA_DECIMALS', async () => { throw new Error('rpc down'); }, 6, 20)).rejects.toThrow('rpc down');
    await expect(checkDecimals('SEPOLIA_TOKEN', 'SEPOLIA_DECIMALS', () => never(), 6, 20)).rejects.toThrow(/SEPOLIA_TOKEN decimals timed out/);
  });
});
