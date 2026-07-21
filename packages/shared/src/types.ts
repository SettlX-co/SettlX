export type Currency = 'USDC' | 'EURC';
export type FxMode = 'NONE' | 'PATH_PAYMENT';

export type PartyType = 'BUYER' | 'SELLER' | 'INSPECTOR' | 'PARTNER' | 'BANK';
export type KycStatus = 'PENDING' | 'PASSED' | 'REJECTED';

export type InspectionProvider = 'VALLIS' | 'OUTSPECTION' | 'LOCAL';
export type InspectionStatus = 'REQUESTED' | 'DEPLOYED' | 'PASS' | 'FAIL';

export interface Party {
  id: string;
  type: PartyType;
  legalName: string;
  jurisdiction: string;
  kycStatus: KycStatus;
  walletAddress?: string;
}

export interface Deal {
  id: string;
  reference: string;
  buyerId: string;
  sellerId: string;
  corridor?: string;
  assetDescription?: string;
  fundingCurrency: Currency;
  payoutCurrency: Currency;
  fxMode: FxMode;
  maxSlippageBps: number;
  totalAmount: number;
  partialPct: number;
  feeBps: number;
  state: string;
  escrowAddress?: string;
}
