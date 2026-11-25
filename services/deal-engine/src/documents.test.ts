import { feeRows } from './documents';

// The fee lines a generated document (contract, proforma) shows: the whole fee the escrow takes, and on a back-to-back
// sale the back-to-back part of it, which the end buyer is told of (spec §3) and the deal page shows on its own line.
describe('the fee lines of a generated document', () => {
  it('an ordinary deal: the platform fee alone, as before', () => {
    expect(feeRows({ lang: 'en', feeAmount: '20.00', fundingCurrency: 'USDC' }))
      .toEqual([['Platform fee (borne by the buyer)', '20.00 USDC']]);
    expect(feeRows({ lang: 'en', feeAmount: '20.00', b2bFeeAmount: '0.0', fundingCurrency: 'USDC' }))
      .toEqual([['Platform fee (borne by the buyer)', '20.00 USDC']]);
  });

  it('a back-to-back sale: the whole fee charged, then the back-to-back part of it', () => {
    expect(feeRows({ lang: 'en', feeAmount: '30.0', b2bFeeAmount: '10.0', fundingCurrency: 'USDC' })).toEqual([
      ['Platform fee (borne by the buyer)', '30.0 USDC'],
      ['of which back-to-back fee', '10.0 USDC'],
    ]);
    expect(feeRows({ lang: 'fr', feeAmount: '30.0', b2bFeeAmount: '10.0', fundingCurrency: 'EUR' })).toEqual([
      ["Frais de plateforme (à la charge de l'acheteur)", '30.0 EUR'],
      ['dont frais adossés', '10.0 EUR'],
    ]);
  });

  it('no fee: no line', () => {
    expect(feeRows({ lang: 'en', fundingCurrency: 'USDC' })).toEqual([]);
  });
});
