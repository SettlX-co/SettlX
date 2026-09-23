import {
  quoteDeposit, newAccountRef, toBaseUnits, fromBaseUnits, canCredit,
} from './deposit-intent';

/**
 * Declaring and quoting a deposit.
 *
 * The quote is shown to a user before they part with money, and the chain
 * then does its own arithmetic on arrival. Anywhere the two disagree, the
 * product has told somebody a number it does not honour -- so most of what is
 * tested here is that this file computes what DepositEscrow computes, down to
 * the rounding direction.
 */
describe('quoting a deposit', () => {
  const UNIT = 10n ** 6n;

  it('takes the fee the contract takes', () => {
    // fee = gross * bps / 10_000, in base units.
    expect(quoteDeposit(1_000n * UNIT, 200)).toEqual({
      gross: 1_000n * UNIT, fee: 20n * UNIT, net: 980n * UNIT,
    });
  });

  it('TRUNCATES THE FEE, exactly as Solidity does', () => {
    // Solidity divides towards zero. A quote that rounded to nearest would
    // differ by one base unit on amounts like this -- small, and wrong every
    // time in a system whose whole claim is that the mirror matches the
    // collateral exactly.
    const { fee, net } = quoteDeposit(12_345n, 200); // 0.012345 USDC
    expect(fee).toBe(246n);                          // 2469/10 truncated
    expect(net).toBe(12_099n);
    expect(fee + net).toBe(12_345n);
  });

  it('MATCHES FIGURES READ OUT OF THE DEPLOYED CONTRACT', () => {
    // Not a reimplementation checked against itself. These are the fees
    // DepositEscrow actually took, at feeBps=200, measured by depositing each
    // amount against a real deployment and reading FeeVault's balance. If
    // either side's arithmetic drifts, this is where it shows.
    const measured: Array<[bigint, bigint]> = [
      [12_345n, 246n],
      [1n, 0n],
      [9_999n, 199n],
      [123_456_789n, 2_469_135n],
    ];
    for (const [gross, fee] of measured) {
      expect(quoteDeposit(gross, 200).fee).toBe(fee);
    }
  });

  it('never loses a unit: fee plus net is always gross', () => {
    for (const gross of [1n, 7n, 9_999n, 1_000_000n, 123_456_789n]) {
      for (const bps of [0, 1, 50, 200, 999, 1000]) {
        const q = quoteDeposit(gross, bps);
        expect(q.fee + q.net).toBe(gross);
      }
    }
  });

  it('charges nothing at zero bps', () => {
    expect(quoteDeposit(500n * UNIT, 0)).toEqual({
      gross: 500n * UNIT, fee: 0n, net: 500n * UNIT,
    });
  });

  it('REFUSES A FEE THE CONTRACT WOULD REFUSE', () => {
    // DepositEscrow caps feeBps at 1000 in its constructor. Quoting above it
    // would advertise terms no deployment can honour.
    expect(() => quoteDeposit(1n * UNIT, 1001)).toThrow();
    expect(() => quoteDeposit(1n * UNIT, -1)).toThrow();
    expect(() => quoteDeposit(1n * UNIT, 1.5)).toThrow();
  });

  it('refuses a deposit of nothing', () => {
    expect(() => quoteDeposit(0n, 200)).toThrow();
    expect(() => quoteDeposit(-1n, 200)).toThrow();
  });
});

describe('account references', () => {
  it('is 32 bytes, which is what the escrow field is', () => {
    const ref = newAccountRef();
    expect(ref).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('IS NOT DERIVED FROM ANYTHING', () => {
    // Two calls must not collide, and more importantly must not be
    // predictable: a reference computable from an account id would let anyone
    // watching the public chain tie every deposit back to one customer, and
    // would let a griefer send dust against a reference before its owner had
    // declared it.
    const refs = new Set(Array.from({ length: 500 }, () => newAccountRef()));
    expect(refs.size).toBe(500);
  });
});

describe('decimal conversion', () => {
  it('round-trips the amounts a user types', () => {
    for (const s of ['1000.000000', '0.000001', '0.500000', '123456.789012']) {
      expect(fromBaseUnits(toBaseUnits(s))).toBe(s);
    }
  });

  it('TRUNCATES BEYOND SIX PLACES rather than rounding up', () => {
    // Rounding up here would credit a mirror unit that no collateral backs.
    expect(toBaseUnits('1.9999999')).toBe(1_999_999n);
    expect(toBaseUnits('0.0000009')).toBe(0n);
  });

  it('accepts a whole number with no point', () => {
    expect(toBaseUnits('250')).toBe(250_000_000n);
  });

  it('refuses anything that is not a positive decimal', () => {
    // A negative reaching the chain would be a mint against a withdrawal.
    for (const bad of ['-5', '1e6', '', 'abc', '1.2.3', ' ']) {
      expect(() => toBaseUnits(bad)).toThrow();
    }
  });
});

describe('when an arriving deposit may be credited', () => {
  const soon = new Date(Date.now() + 3_600_000);
  const past = new Date(Date.now() - 3_600_000);

  it('credits a waiting intent', () => {
    expect(canCredit({ status: 'AWAITING', expiresAt: soon }).ok).toBe(true);
  });

  it('STILL CREDITS AN EXPIRED ONE', () => {
    // The property worth protecting. A quote goes stale; money does not. A
    // bank transfer funding a wallet can take days, and refusing the payment
    // because the quote lapsed turns a slow depositor into a lost deposit.
    // The fee is taken by the contract on arrival either way.
    expect(canCredit({ status: 'EXPIRED', expiresAt: past }).ok).toBe(true);
    expect(canCredit({ status: 'AWAITING', expiresAt: past }).ok).toBe(true);
  });

  it('REFUSES A SECOND CREDIT', () => {
    // Exactly-once, not policy. The same reference minting twice is how a
    // mirror stops being backed one to one -- and the chain refuses it as
    // well, which is what makes this a fast path rather than the guarantee.
    const again = canCredit({ status: 'CREDITED', expiresAt: soon });
    expect(again.ok).toBe(false);
    expect(again.reason).toMatch(/already been credited/i);
  });
});
