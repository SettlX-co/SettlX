import { Keypair } from '@stellar/stellar-sdk';
import { lookup } from './secret-source';

function load(name: string): Keypair {
  const secret = lookup(name);
  if (!secret) throw new Error(`Missing ${name} (env, secrets file or vault — see SECRET_PROVIDER). Run keygen.ts first.`);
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
