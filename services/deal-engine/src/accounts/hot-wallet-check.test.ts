import { hotWalletAgainstAccounts } from './hot-wallet-check';

describe('the hot wallet against the accounts', () => {
  it('holds every account, the public payouts not burned yet and the sale money held on back-to-back links', () => {
    expect(hotWalletAgainstAccounts({ inHot: 1_550n, accounts: 1_000n, publicInFlight: 150n, b2bHeld: 400n, loansInFlight: 0n, loanReturnsWaiting: 0n }))
      .toEqual({ equal: true, difference: 0n });
  });

  it('money held on a link and not counted reads as a difference', () => {
    expect(hotWalletAgainstAccounts({ inHot: 1_550n, accounts: 1_000n, publicInFlight: 150n, b2bHeld: 0n, loansInFlight: 0n, loanReturnsWaiting: 0n }))
      .toEqual({ equal: false, difference: 400n });
  });

  it('holds the loan repayments taken from accounts or collections and not moved to the lender wallet yet', () => {
    expect(hotWalletAgainstAccounts({ inHot: 1_800n, accounts: 1_000n, publicInFlight: 150n, b2bHeld: 400n, loansInFlight: 250n, loanReturnsWaiting: 0n }))
      .toEqual({ equal: true, difference: 0n });
    expect(hotWalletAgainstAccounts({ inHot: 1_550n, accounts: 1_000n, publicInFlight: 150n, b2bHeld: 400n, loansInFlight: 250n, loanReturnsWaiting: 0n }))
      .toEqual({ equal: false, difference: -250n });
  });

  it("holds what was collected from a financed deal's buyer and waits, recorded nowhere, on a loan not seen delivered", () => {
    expect(hotWalletAgainstAccounts({ inHot: 1_300n, accounts: 1_000n, publicInFlight: 0n, b2bHeld: 0n, loansInFlight: 0n, loanReturnsWaiting: 300n }))
      .toEqual({ equal: true, difference: 0n });
  });

  it('a shortfall shows as a negative difference', () => {
    expect(hotWalletAgainstAccounts({ inHot: 1_000n, accounts: 1_000n, publicInFlight: 0n, b2bHeld: 400n, loansInFlight: 0n, loanReturnsWaiting: 0n }))
      .toEqual({ equal: false, difference: -400n });
  });
});
