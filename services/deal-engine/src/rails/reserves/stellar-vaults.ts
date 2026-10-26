import {
  BASE_FEE, Keypair, Memo, Operation, TransactionBuilder, type Transaction,
} from '@stellar/stellar-sdk';
import { toStellarAmount } from '../fees';
import { assetBalance, findByMemo, type StellarRail } from '../stellar';
import type { MoveRow, ReserveDriver, VaultRow } from './runner';

/**
 * Reserve vaults on Stellar: plain accounts with native multisig.
 *
 * Each vault account has three owner keys of weight 1, its own master key
 * set to weight 0 (thrown away at creation), and thresholds low 1, medium 2,
 * high 2. So:
 *   - a payment out needs two owners (medium);
 *   - BUMPING THE SEQUENCE NUMBER needs one owner (low) -- and that is the
 *     cancel: a transfer out is pre-signed against the next sequence number,
 *     so moving the sequence on makes it invalid for ever.
 *
 * The delay is the transaction's own time bound: a transfer out is signed
 * with minTime = now + delay, so the network refuses it before then.
 * Stellar has no registry contract, so "only to listed wallets" is enforced
 * by SettlX when it proposes; the delay and the one-owner cancel are what
 * stop a theft by two stolen keys.
 *
 * A vault holds no XLM: its reserves and fees are sponsored.
 */
export function stellarReserveDriver(rail: StellarRail, delaySecs: number, decimals: number): ReserveDriver {
  const fee = (n: number) => String(Number(BASE_FEE) * n);
  const bump = async (tx: Transaction) => {
    const fb = TransactionBuilder.buildFeeBumpTransaction(rail.sponsor, fee(10), tx, rail.passphrase);
    fb.sign(rail.sponsor);
    return (await rail.horizon.submitTransaction(fb)).hash;
  };

  return {
    network: 'stellar-testnet',
    oneOutflowPerVault: true,
    hotAddress: () => rail.treasury.publicKey(),
    hotBalance: () => assetBalance(rail, rail.treasury.publicKey(), decimals),
    inflowBalance: async () => 0n,
    vaultBalance: (address) => assetBalance(rail, address, decimals).catch(() => 0n),

    async createVault() {
      const vault = Keypair.random();
      const owners = [Keypair.random(), Keypair.random(), Keypair.random()];
      const sponsor = await rail.horizon.loadAccount(rail.sponsor.publicKey());
      const src = { source: vault.publicKey() };
      const b = new TransactionBuilder(sponsor, { fee: fee(10), networkPassphrase: rail.passphrase })
        .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: vault.publicKey() }))
        .addOperation(Operation.createAccount({ destination: vault.publicKey(), startingBalance: '0' }))
        .addOperation(Operation.changeTrust({ asset: rail.asset, ...src }));
      for (const o of owners) b.addOperation(Operation.setOptions({ signer: { ed25519PublicKey: o.publicKey(), weight: 1 }, ...src }));
      b.addOperation(Operation.setOptions({ masterWeight: 0, lowThreshold: 1, medThreshold: 2, highThreshold: 2, ...src }))
        .addOperation(Operation.endSponsoringFutureReserves(src));
      const tx = b.setTimeout(120).build();
      tx.sign(rail.sponsor, vault);
      await rail.horizon.submitTransaction(tx);
      // The vault's own key now has no weight: it is not kept.
      return {
        address: vault.publicKey(),
        owners: owners.map((o) => o.publicKey()),
        secrets: owners.map((o) => o.secret()),
        activeAt: new Date(),
      };
    },

    async sweep() {
      throw new Error('Stellar deposits are swept into the hot wallet; nothing to sweep');
    },

    async park(vault, amount) {
      const src = await rail.horizon.loadAccount(rail.treasury.publicKey());
      const tx = new TransactionBuilder(src, { fee: fee(2), networkPassphrase: rail.passphrase })
        .addOperation(Operation.payment({ destination: vault, asset: rail.asset, amount: toStellarAmount(amount) }))
        .setTimeout(120).build();
      tx.sign(rail.treasury);
      return bump(tx);
    },

    async proposeMove(vault: VaultRow, secrets: string[], to: string, amount: bigint, ref: string) {
      const account = await rail.horizon.loadAccount(vault.address);
      const minTime = Math.floor(Date.now() / 1000) + delaySecs;
      const tx = new TransactionBuilder(account, {
        fee: fee(2), networkPassphrase: rail.passphrase,
        timebounds: { minTime, maxTime: minTime + 7 * 24 * 3600 },
      })
        .addMemo(Memo.hash(ref.replace(/^0x/, '')))
        .addOperation(Operation.payment({ destination: to, asset: rail.asset, amount: toStellarAmount(amount) }))
        .build();
      // Two owners: the medium threshold a payment needs.
      tx.sign(Keypair.fromSecret(secrets[0]), Keypair.fromSecret(secrets[1]));
      return { readyAt: new Date(minTime * 1000), signed: tx.toXDR() };
    },

    async executeMove(vault: VaultRow, move: MoveRow) {
      const done = await findByMemo(rail, vault.address, move.ref);
      if (done) return done;
      if (!move.signed) throw new Error('the transfer was never signed');
      const tx = TransactionBuilder.fromXDR(move.signed, rail.passphrase) as Transaction;
      return bump(tx);
    },

    async retire() {
      // Nothing to do on the chain: an empty vault simply receives nothing more.
    },
  };
}

/**
 * Cancel a pending transfer out of a Stellar vault: one owner moves the
 * vault's sequence number on, and the pre-signed transfer can never be valid.
 */
export async function cancelStellarMove(rail: StellarRail, vaultAddress: string, ownerSecret: string): Promise<string> {
  const account = await rail.horizon.loadAccount(vaultAddress);
  const tx = new TransactionBuilder(account, { fee: String(Number(BASE_FEE) * 2), networkPassphrase: rail.passphrase })
    .addOperation(Operation.bumpSequence({ bumpTo: (BigInt(account.sequenceNumber()) + 10n).toString() }))
    .setTimeout(120).build();
  tx.sign(Keypair.fromSecret(ownerSecret));
  const fb = TransactionBuilder.buildFeeBumpTransaction(rail.sponsor, String(Number(BASE_FEE) * 10), tx, rail.passphrase);
  fb.sign(rail.sponsor);
  return (await rail.horizon.submitTransaction(fb)).hash;
}
