import {
  Keypair, Horizon, TransactionBuilder, Operation, Asset, Networks,
  BASE_FEE, FeeBumpTransaction, Transaction, Account, xdr, hash,
} from '@stellar/stellar-sdk';

const HORIZON_URL = process.env.HORIZON_URL ?? 'https://horizon-testnet.stellar.org';
const NETWORK = Networks.TESTNET;

export const server = new Horizon.Server(HORIZON_URL);

export interface EscrowSigners {
  settlx: Keypair;
  delubac: Keypair;
  arbitration: Keypair;
}

function feeTimes(n: number): string {
  return String(Number(BASE_FEE) * n);
}

function requiredIssuer(): string {
  const issuer = process.env.ASSET_ISSUER_PUBKEY;
  if (!issuer) throw new Error('Missing ASSET_ISSUER_PUBKEY in environment (.env).');
  return issuer;
}

// Step 1: create the sponsored escrow account (zero XLM of its own).
export async function createSponsoredAccount(sponsor: Keypair, newAccount: Keypair): Promise<void> {
  const sponsorAcc = await server.loadAccount(sponsor.publicKey());
  const tx = new TransactionBuilder(sponsorAcc, { fee: feeTimes(3), networkPassphrase: NETWORK })
    .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: newAccount.publicKey() }))
    .addOperation(Operation.createAccount({ destination: newAccount.publicKey(), startingBalance: '0' }))
    .addOperation(Operation.endSponsoringFutureReserves({ source: newAccount.publicKey() }))
    .setTimeout(120)
    .build();
  tx.sign(sponsor);
  tx.sign(newAccount);
  await submitWithFeeBump(sponsor, tx);
}

// Step 2: build the timelock REFUND transaction.
// escrow -> buyer, sends both USDC and EURC balances back, executable only
// AFTER refundDeadline (minTime). Pre-authorized: needs no live signature at
// execution time. Anyone can submit it once the deadline passes.
// Built against escrowSeq+1 so it can be registered as a preAuthTx signer.
export async function buildTimelockRefund(
  escrowPublicKey: string,
  buyerAddress: string,
  refundDeadlineUnix: number,
  amounts: { usdc: string; eurc: string },
): Promise<{ xdr: string; hashBuf: Buffer }> {
  const usdc = new Asset('USDC', requiredIssuer());
  const eurc = new Asset('EURC', requiredIssuer());

  // The refund tx consumes the escrow's NEXT sequence (the one after account creation).
  const loaded = await server.loadAccount(escrowPublicKey);
  const nextSeq = (BigInt(loaded.sequenceNumber()) + 1n).toString();
  const source = new Account(escrowPublicKey, (BigInt(nextSeq) - 1n).toString());

  const builder = new TransactionBuilder(source, { fee: feeTimes(2), networkPassphrase: NETWORK })
    .addOperation(Operation.payment({ destination: buyerAddress, asset: usdc, amount: amounts.usdc }));

  if (Number(amounts.eurc) > 0) {
    builder.addOperation(Operation.payment({ destination: buyerAddress, asset: eurc, amount: amounts.eurc }));
  }

  const tx = builder
    .setTimebounds(refundDeadlineUnix, 0) // minTime = deadline, no maxTime
    .build();

  return { xdr: tx.toXDR(), hashBuf: tx.hash() };
}

// Step 3: provision the escrow in ONE sponsored transaction:
// USDC + EURC trustlines, 2-of-3 signers, preAuthTx refund signer,
// thresholds = 2, master key disabled. All subentry reserves paid by sponsor.
export async function provisionEscrowSponsored(
  sponsor: Keypair,
  escrow: Keypair,
  signers: EscrowSigners,
  refundTxHash: Buffer,
): Promise<void> {
  const usdc = new Asset('USDC', requiredIssuer());
  const eurc = new Asset('EURC', requiredIssuer());
  const escrowAcc = await server.loadAccount(escrow.publicKey());

  const tx = new TransactionBuilder(escrowAcc, { fee: feeTimes(8), networkPassphrase: NETWORK })
    .addOperation(Operation.beginSponsoringFutureReserves({
      sponsoredId: escrow.publicKey(), source: sponsor.publicKey(),
    }))
    .addOperation(Operation.changeTrust({ asset: usdc }))
    .addOperation(Operation.changeTrust({ asset: eurc }))
    .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: signers.settlx.publicKey(), weight: 1 } }))
    .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: signers.delubac.publicKey(), weight: 1 } }))
    .addOperation(Operation.setOptions({ signer: { ed25519PublicKey: signers.arbitration.publicKey(), weight: 1 } }))
    .addOperation(Operation.setOptions({ signer: { preAuthTx: refundTxHash, weight: 1 } }))
    .addOperation(Operation.endSponsoringFutureReserves({ source: escrow.publicKey() }))
    .addOperation(Operation.setOptions({
      masterWeight: 0, lowThreshold: 2, medThreshold: 2, highThreshold: 2,
    }))
    .setTimeout(120)
    .build();

  tx.sign(escrow);   // authorizes its own setup
  tx.sign(sponsor);  // pays the sponsored reserves
  await submitWithFeeBump(sponsor, tx);
}

export async function buildPayment(
  escrowPublicKey: string, destination: string, amount: string, asset: Asset,
) {
  const account = await server.loadAccount(escrowPublicKey);
  return new TransactionBuilder(account, { fee: feeTimes(2), networkPassphrase: NETWORK })
    .addOperation(Operation.payment({ destination, asset, amount }))
    .setTimeout(120)
    .build();
}

export async function submitWithFeeBump(sponsor: Keypair, inner: Transaction) {
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(sponsor, feeTimes(10), inner, NETWORK);
  feeBump.sign(sponsor);
  return server.submitTransaction(feeBump);
}

export { Keypair, Asset, NETWORK };
