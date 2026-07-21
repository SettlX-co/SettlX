import { Keypair } from '@stellar/stellar-sdk';

function load(name: string): Keypair {
  const secret = process.env[name];
  if (!secret) throw new Error(`Missing ${name} in environment (.env). Run keygen.ts first.`);
  return Keypair.fromSecret(secret);
}

export function loadDealKeys() {
  return {
    sponsor: load('SPONSOR_SECRET'),   // SettlX operational account: reserves + fees
    escrow: load('ESCROW_SECRET'),
    settlx: load('SETTLX_SECRET'),
    delubac: load('DELUBAC_SECRET'),
    arbitration: load('ARBITRATION_SECRET'),
    seller: load('SELLER_SECRET'),
  };
}
