import { checkStamp, startRead } from './start';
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
