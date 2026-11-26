import { ethers } from 'ethers';

/**
 * A malformed SECUREX_LENDER_KEY turns lending off with one loud warning: it
 * never throws out of lenderWallet(), which every secure funding reaches
 * (securex/runtime.ts loanToPayIn -> loans/live.ts liveDisburseDeps), loan or not.
 */

const secrets: Record<string, string | undefined> = {};
jest.mock('../secrets', () => ({ secretOrUndefined: (name: string) => secrets[name] }));
// The wallet built from a key as accounts/hot-wallet.ts does it: ethers refuses a key that is not one.
const built: string[] = [];
jest.mock('../accounts/hot-wallet', () => ({
  hotWallet: () => null,
  securexWalletFromKey: (key: string | undefined) => {
    if (!key) return null;
    built.push(key);
    return { address: new ethers.Wallet(key).address };
  },
  transferStanding: jest.fn(),
  walletPaidIn: jest.fn(),
}));

function load() {
  let mod!: typeof import('./lender-wallet');
  jest.isolateModules(() => { mod = require('./lender-wallet'); });
  return mod;
}

describe('the lender wallet from its key', () => {
  let errors: jest.SpyInstance;
  beforeEach(() => { built.length = 0; errors = jest.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(() => errors.mockRestore());

  it('turns lending off for a malformed key, says so once, and never throws', () => {
    secrets.SECUREX_LENDER_KEY = '0xnot-a-key';
    const { lenderWallet } = load();
    expect(lenderWallet()).toBeNull();
    expect(lenderWallet()).toBeNull();
    expect(built).toEqual(['0xnot-a-key']); // cached: not rebuilt on every funding
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toMatch(/SECUREX_LENDER_KEY.*lending is off/);
    // The refused value is never logged: a key one character off is still a secret.
    expect(JSON.stringify(errors.mock.calls)).not.toContain('not-a-key');
  });

  it('builds the wallet from a good key', () => {
    const key = ethers.Wallet.createRandom().privateKey;
    secrets.SECUREX_LENDER_KEY = key;
    const { lenderWallet } = load();
    expect(lenderWallet()?.address).toBe(new ethers.Wallet(key).address);
    expect(errors).not.toHaveBeenCalled();
  });
});
