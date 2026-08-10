import { Keypair, Horizon } from '@stellar/stellar-sdk';

const server = new Horizon.Server('https://horizon-testnet.stellar.org');

export interface SimulatedWallet {
  publicKey: string;
  secret: string;
  keypair: Keypair;
}

export class StellarManager {
  static async createAndFundWallet(): Promise<SimulatedWallet> {
    const keypair = Keypair.random();
    console.log(`Creating wallet ${keypair.publicKey()} and requesting Friendbot funds...`);
    
    try {
      const response = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(keypair.publicKey())}`);
      if (!response.ok) {
        throw new Error(`Friendbot failed: ${response.statusText}`);
      }
      await response.json();
      console.log(`Wallet ${keypair.publicKey()} funded on Testnet.`);
    } catch (e) {
      console.error('Failed to fund wallet with Friendbot', e);
      throw e;
    }

    return {
      publicKey: keypair.publicKey(),
      secret: keypair.secret(),
      keypair,
    };
  }
}
