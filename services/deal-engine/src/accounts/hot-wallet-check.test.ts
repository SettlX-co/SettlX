import { hotWalletAgainstAccounts } from './hot-wallet-check';

describe('the hot wallet against the accounts', () => {
  it('holds every account, the public payouts not burned yet and the sale money held on back-to-back links', () => {
    expect(hotWalletAgainstAccounts({ inHot: 1_550n, accounts: 1_000n, publicInFlight: 150n, b2bHeld: 400n }))
      .toEqual({ equal: true, difference: 0n });
  });

  it('money held on a link and not counted reads as a difference', () => {
    expect(hotWalletAgainstAccounts({ inHot: 1_550n, accounts: 1_000n, publicInFlight: 150n, b2bHeld: 0n }))
      .toEqual({ equal: false, difference: 400n });
  });

  it('a shortfall shows as a negative difference', () => {
    expect(hotWalletAgainstAccounts({ inHot: 1_000n, accounts: 1_000n, publicInFlight: 0n, b2bHeld: 400n }))
      .toEqual({ equal: false, difference: -400n });
  });
});
