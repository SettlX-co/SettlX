import { ethers } from 'ethers';
import { ERC20_ABI, ESCROW_ABI } from './abi';
import { findCharge, type FoundCharge } from './charges';
import { GAS_CALL, GAS_CREATE, GAS_CREATE_HYBRID, GAS_PURGE, gasForHybridRider, gasForRider, gasForSignatures, isHybridSignature, makeProvider, awaitReceipt as sharedAwaitReceipt } from './provider';
import {
  activatePayload, releasePayload, refundPayload, chargeBufferPayload, permitPayload, destroyPayload, topUpBufferPayload, riderPayload, assertRiderTable, ESCROW_OP, type EscrowOp,
  type TypedPayload,
} from './typed-data';

/**
 * The order in `contracts/DealEscrow.sol:28`. Index-mapped, so the order here
 * is load-bearing: a wrong order reports a plausible state for the wrong
 * number and nothing throws.
 */
/**
 * How long to wait for a receipt before giving up and saying so.
 *
 * A block is produced within about two seconds of a transaction arriving, and
 * a healthy send is mined in roughly four. This is far above that on purpose.
 *
 * The devnet validator runs under `cpus: 1.0` and a 1.2GB heap -- the
 * "lightest chain that works" the deployment deliberately asks for -- and
 * under a burst of signature-verifying transactions it occasionally takes tens
 * of seconds to mine one that it accepted immediately. A deadline tight enough
 * to catch a genuinely lost transaction quickly is therefore also tight enough
 * to call a merely slow one lost, and calling a slow transaction lost is the
 * more expensive mistake: the deal did settle, and the caller has been told it
 * did not.
 *
 * So this is a ceiling on hanging, not a liveness expectation.
 */
const DEFAULT_RECEIPT_TIMEOUT_MS = 150_000;

/** The devnet's chain id; test money is refused anywhere else. */
const DEVNET_CHAIN_ID = 90210n;
/**
 * The Issuer bucket test money is booked under. Named so the backing ledger
 * says plainly what it is: no origin chain holds collateral for it.
 */
const DEVNET_TEST_ORIGIN = ethers.id('devnet-test-funds');

const STATES = [
  'None', 'Created', 'Funded', 'Active',
  'Disputed', 'Settled', 'Refunded', 'Shredded',
] as const;

export type DealStateName = (typeof STATES)[number];

export interface DealState {
  buyer: string;
  seller: string;
  platform: string;
  token: string;
  total: bigint;
  released: bigint;
  /** The guaranty fund posted on top of `total`. Costs are paid from it. */
  buffer: bigint;
  /** The platform's fee, paid out of `buffer` when the deal activates. */
  fee: bigint;
  /** How much of `buffer` has gone: the fee plus any charged costs. */
  bufferSpent: bigint;
  deadline: bigint;
  state: DealStateName;
  contentHash: string;
}

export interface CreateArgs {
  dealId: string;
  buyer: string;
  seller: string;
  platform: string;
  /** The goods price, in token base units. Paid to the seller. */
  total: bigint;
  /**
   * The guaranty fund the buyer posts ON TOP of `total` -- ten per cent by
   * the application's convention. `fund` pulls `total + buffer`, so a buyer
   * who approved only `total` cannot fund the deal at all.
   */
  buffer: bigint;
  /**
   * The platform's fee, paid out of `buffer` at activation. The contract
   * refuses a fee larger than the buffer, because a fee that cannot be paid
   * would leave the deal stuck in Funded with the buyer's money inside it.
   */
  fee: bigint;
  deadline: bigint;
  contentHash: string;
  commitments: [string, string, string];
  content: Uint8Array;
  /**
   * A hybrid deal (DealEscrow.createHybrid): ML-DSA-65 (scheme 2) and keccak256 of each seat's post-quantum public
   * key, [buyer, seller, platform]. Absent for a legacy deal.
   */
  pq?: { scheme: 2; commitments: [string, string, string] };
}

export interface SecurexConfig {
  rpcUrl: string;
  escrow: string;
  token: string;
  /**
   * The platform's relaying key. It holds `REGISTRAR_ROLE` and it is the ONLY
   * account that sends a transaction in this package.
   *
   * That is the product property, not an implementation detail: counterparties
   * sign typed data and never send anything, so they never hold gas, never see
   * a wallet prompt, and never need a funded account.
   */
  registrarKey: string;
  chainId?: number;
  /** The Issuer, for `devnetIssue`. Optional: only the devnet uses it. */
  issuer?: string;
  /**
   * Reuse an existing provider instead of creating one.
   *
   * Every live `JsonRpcProvider` polls on a timer whether or not anybody is
   * waiting on it, so a process that builds several is several times the
   * request rate against one node for no benefit. A host that already has one
   * -- `deal-engine`, or a test suite -- should hand it over. `rpcUrl` is
   * ignored when this is set.
   */
  provider?: ethers.JsonRpcProvider;
  /** Override the receipt deadline. See DEFAULT_RECEIPT_TIMEOUT_MS. */
  receiptTimeoutMs?: number;
}

export interface Securex {
  readonly escrowAddress: string;
  readonly tokenAddress: string;
  chainId(): Promise<bigint>;
  /** The same client in another mirror token: same provider, same registrar (one nonce counter), same escrow. */
  withToken(token: string): Securex;

  createDeal(a: CreateArgs): Promise<{ txHash: string }>;
  fundFrom(dealId: string, funder: ethers.Signer): Promise<{ txHash: string }>;
  activateDeal(dealId: string, nonce: bigint, sigs: string[]): Promise<{ txHash: string }>;
  releaseTo(
    dealId: string, to: string, amount: bigint, nonce: bigint, sigs: string[],
  ): Promise<{ txHash: string }>;

  /**
   * Fund a deal for a buyer who sends nothing: the platform relays their
   * EIP-2612 permit for exactly `total + buffer`, then `fund`. Both are
   * registrar transactions; the buyer only signed.
   */
  permitAndFund(dealId: string, owner: string, deadline: bigint, signature: string): Promise<{ txHash: string }>;
  /** Pay a cost out of the guaranty fund. Two signatures, one of them the buyer's. */
  chargeBuffer(
    dealId: string, to: string, amount: bigint, nonce: bigint, sigs: string[],
  ): Promise<{ txHash: string }>;
  /**
   * Add to a live deal's guaranty fund for a buyer who sends nothing: the
   * platform relays their EIP-2612 permit for exactly `amount`, then
   * `topUpBuffer` with their TopUpBuffer signature. Both are registrar
   * transactions; the buyer only signed.
   */
  permitAndTopUp(
    dealId: string, owner: string, amount: bigint, permitDeadline: bigint, permitSignature: string,
    nonce: bigint, topUpSignature: string,
  ): Promise<{ txHash: string }>;
  /** Everything not yet released back to the buyer, and the unspent fund. */
  refundDeal(dealId: string, nonce: bigint, sigs: string[]): Promise<{ txHash: string }>;
  /** Close a deal that was created and never funded. Registrar only. */
  cancelDeal(dealId: string): Promise<{ txHash: string }>;
  /**
   * Record that a holder destroyed their share of a closed deal. The second
   * attestation marks the deal Shredded. Anyone may relay a holder's signature.
   */
  attestShareDestroyed(dealId: string, nonce: bigint, signature: string): Promise<{ txHash: string }>;
  /** Blank a shredded deal's record: parties and amounts, for good. */
  purgeDeal(dealId: string): Promise<{ txHash: string }>;
  /**
   * TEST MONEY, devnet only: issue mirror tokens to `to` through the Issuer,
   * under an origin named for what it is, with no deposit behind them. Refused
   * on any chain other than the devnet (90210). The same `depositRef` twice
   * is the Issuer's "already used" -- treated as done, so a retried funding
   * step does not fail on money it already received.
   */
  devnetIssue(to: string, amount: bigint, depositRef: string): Promise<{ txHash: string | null }>;

  /**
   * Mint for a CONFIRMED deposit on an origin chain, under that chain's
   * origin. One `depositRef`, one mint: a repeat is the Issuer's "already
   * used", reported as `{ txHash: null }` so a watcher rerun after a crash
   * does not fail on money it already credited.
   */
  issueDeposit(to: string, amount: bigint, origin: string, depositRef: string): Promise<{ txHash: string | null }>;
  /**
   * Burn `amount` from `owner` so the collateral can be paid out on `origin`.
   *
   * The token's burn spends an allowance to the Issuer, so the holder
   * consents by signing a permit (`redeemPermitDigest`); this relays it and
   * burns, and the holder sends nothing. A `redemptionRef` already burned is
   * `{ txHash: null }`. Refused by the Issuer when the origin's backing
   * cannot cover it.
   */
  redeemWithPermit(
    owner: string, amount: bigint, origin: string, redemptionRef: string, deadline: bigint, signature: string,
    /** What the permit allows, when one permit covers several withdrawals (a split): their total. */
    permitValue?: bigint,
  ): Promise<{ txHash: string | null }>;
  /** Has this redemption been burned already? */
  redemptionDone(redemptionRef: string): Promise<boolean>;
  /** How much collateral the Issuer counts on `origin`. */
  backing(origin: string): Promise<bigint>;

  readDeal(dealId: string): Promise<DealState>;
  tokenBalance(who: string): Promise<bigint>;
  tokenDecimals(): Promise<number>;

  /** The payload a counterparty signs to activate. Never hand-build this. */
  activateDigest(dealId: string, nonce: bigint): Promise<TypedPayload>;
  /** The payload a counterparty signs to release. Never hand-build this. */
  releaseDigest(dealId: string, to: string, amount: bigint, nonce: bigint): Promise<TypedPayload>;
  refundDigest(dealId: string, nonce: bigint): Promise<TypedPayload>;
  chargeBufferDigest(dealId: string, to: string, amount: bigint, nonce: bigint): Promise<TypedPayload>;
  topUpBufferDigest(dealId: string, amount: bigint, nonce: bigint): Promise<TypedPayload>;
  /** Commit a deal's rider (registrar), on the seller's ApproveRider signature. */
  setRider(dealId: string, payee: string, nonces: bigint[], amounts: bigint[], nonce: bigint, sig: string): Promise<{ txHash: string }>;
  /** DealEscrow.pqBindingOf: the verifier (zero on a legacy deal) and the seat commitments. */
  pqBindingOf(dealId: string): Promise<{ verifier: string; commitments: [string, string, string] }>;
  /** The deal's rider: payee zero when none was set. */
  riderOf(dealId: string): Promise<{ payee: string; outstanding: bigint; nonces: bigint[]; amounts: bigint[] }>;
  /** The carve-out committed under a release nonce (0 when none); still readable once paid, until the purge. */
  carveOut(dealId: string, nonce: bigint): Promise<bigint>;
  riderDigest(dealId: string, payee: string, tableHash: string, nonce: bigint): Promise<TypedPayload>;
  /**
   * Has the escrow taken this nonce for this operation on this deal? What
   * tells a landed step from one that never ran. Asked of the operation's own
   * domain: the same number spent by another operation reads false here.
   */
  nonceUsed(dealId: string, op: EscrowOp, nonce: bigint): Promise<boolean>;
  /**
   * What the fund charge with this nonce paid on this deal, read from its
   * transaction (charges.ts findCharge), or null when none is found: the
   * escrow's events carry no amounts.
   */
  chargeOf(dealId: string, nonce: bigint): Promise<FoundCharge | null>;
  destroyDigest(dealId: string, nonce: bigint): Promise<TypedPayload>;
  /**
   * The permit a buyer signs so the escrow may pull `value` from `owner`.
   * Carries the token's CURRENT nonce for `owner`: a permit is good once,
   * and one signed against a stale nonce is refused by the token.
   */
  permitDigest(owner: string, value: bigint, deadline: bigint): Promise<TypedPayload>;
  /** The permit a holder signs so the Issuer may burn `value` for a withdrawal. */
  redeemPermitDigest(owner: string, value: bigint, deadline: bigint): Promise<TypedPayload>;
}

export function connect(cfg: SecurexConfig): Securex {
  const provider = cfg.provider ?? makeProvider(cfg.rpcUrl, cfg.chainId);

  /**
   * The registrar is wrapped in a `NonceManager`, and that is not optional.
   *
   * A plain `Wallet` asks the node for its next nonce on every send. This
   * account signs `create`, `activate` and `release` in one flow with other
   * parties' transactions interleaved, and the node's answer lags what has
   * been sent but not yet mined -- so two get signed with the same nonce, the
   * second is below the account's nonce by the time it arrives, and it sits in
   * the pool forever while the caller waits on a receipt that cannot come.
   * Observed on this chain: nonce 72 stranded behind an account already at 73.
   */
  const registrar = new ethers.NonceManager(new ethers.Wallet(cfg.registrarKey, provider));
  return bind(cfg, provider, registrar);
}

/**
 * The client over one provider and one registrar, in `cfg.token`. Everything
 * per token lives here; the provider and the registrar's nonce counter are
 * the caller's, so every token view shares them.
 */
function bind(cfg: SecurexConfig, provider: ethers.JsonRpcProvider, registrar: ethers.NonceManager): Securex {
  const RECEIPT_TIMEOUT_MS = cfg.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS;

  const escrow = new ethers.Contract(cfg.escrow, ESCROW_ABI as unknown as string[], registrar);
  const token = new ethers.Contract(cfg.token, ERC20_ABI as unknown as string[], provider);

  let cachedChainId: bigint | undefined;
  let cachedDecimals: number | undefined;
  let cachedTokenName: string | undefined;
  const tokenName = async (): Promise<string> => {
    if (cachedTokenName === undefined) cachedTokenName = String(await token.name());
    return cachedTokenName;
  };
  const asRegistrar = token.connect(registrar) as ethers.Contract;

  const issuerContract = (): ethers.Contract => {
    if (!cfg.issuer) throw new Error('no Issuer configured');
    return new ethers.Contract(cfg.issuer, [
      'function issue(address token, address to, uint256 amount, bytes32 origin, bytes32 depositRef)',
      'function redeem(address token, address from, uint256 amount, bytes32 origin, bytes32 redemptionRef)',
      'function backing(address token, bytes32 origin) view returns (uint256)',
      'function redemptionUsed(bytes32 redemptionRef) view returns (bool)',
      'function depositUsed(bytes32 depositRef) view returns (bool)',
    ], registrar);
  };

  const chainId = async (): Promise<bigint> => {
    if (cachedChainId === undefined) cachedChainId = (await provider.getNetwork()).chainId;
    return cachedChainId;
  };

  /**
   * Send, wait, and RESYNC THE NONCE IF ANYTHING GOES WRONG.
   *
   * The reset is the whole point of this wrapper and it is not defensive
   * tidying. `NonceManager` increments a local counter when it hands out a
   * nonce, and it does not put it back if the send fails -- so after one
   * rejected transaction the counter is permanently one ahead of the chain,
   * and every later send from this account is refused by the node with
   * "Transaction nonce is too distant from current sender nonce".
   *
   * This account is the platform's relay. Every deal on the platform goes
   * through it. So without the reset, a single reverted call -- a deal created
   * twice, a release below quorum, anything a caller can trigger -- wedges
   * settlement for every user until the process restarts, and the error
   * blames the nonce rather than whatever actually failed.
   *
   * Found by an integration test whose second case inherited the first's
   * poisoned counter; `refuses a release carrying only one signature` now
   * pins it, because that test deliberately fails a send and then requires
   * the next one to work.
   */
  /**
   * Wait for a receipt by ASKING FOR IT, not by waiting to be told.
   *
   * `tx.wait()` subscribes to new blocks and re-checks on each one. That is
   * correct on a chain that produces blocks on a schedule and WRONG here:
   * SecureX runs `xemptyblockperiodseconds: 86400`, so it mines a block when
   * a transaction arrives and then nothing for a day.
   *
   * The race that follows is nasty because it is invisible. If the block
   * carrying the transaction is produced before `wait()` has subscribed, the
   * next block event never comes -- and `wait()` sits forever on a receipt
   * that is already sitting on the chain. Intermittent, roughly one run in
   * three, and every diagnostic points somewhere else: the transaction did
   * land, the node is idle and healthy, the RPC returns 200 to everything.
   * Confirmed by reading a "stuck" deal straight off the contract and finding
   * it in state Created while the caller was still waiting to be told.
   *
   * Polling for the receipt on our own timer has no such dependency. It costs
   * one `eth_getTransactionReceipt` every interval and it cannot miss an
   * event, because it is not listening for one.
   */
  // The shared implementation, so this package and its callers cannot drift.
  const awaitReceipt = (tx: ethers.ContractTransactionResponse) =>
    sharedAwaitReceipt(provider, tx.hash, RECEIPT_TIMEOUT_MS);

  /**
   * Send, wait, and resync the nonce on failure.
   *
   * **The nonce reset.** `NonceManager` increments a local counter when it
   * hands out a nonce and does not put it back when the send fails, so one
   * rejected transaction leaves the counter permanently ahead of the chain
   * and every later send is refused with "Transaction nonce is too distant
   * from current sender nonce". This account is the platform's relay -- every
   * deal goes through it -- so without the reset a single caller-triggerable
   * revert wedges settlement for every user.
   *
   * **And deliberately NO automatic resend.** An earlier version resent once
   * on a timeout, reasoning that a dropped transaction consumed no nonce. That
   * reasoning is wrong whenever the transaction was merely slow rather than
   * lost: the original landed, and the resend arrived at an escrow whose deal
   * nonce was already spent, reverting -- so a flow that would have succeeded
   * failed *because* of the retry. A timeout here means "unknown", not
   * "failed", and deciding to retry needs the deal's state, which is the
   * caller's to read.
   *
   * **The hash travels with a failure after broadcast.** An error from waiting
   * on the receipt (a timeout, a revert, an RPC error) carries `txHash`, the
   * transaction that was put on the wire, so the caller can ask what became
   * of it later. An error from the send itself carries none: no hash is known.
   */
  const send = async (
    call: () => Promise<ethers.ContractTransactionResponse>,
  ): Promise<{ txHash: string }> => {
    let tx: ethers.ContractTransactionResponse;
    try {
      tx = await call();
    } catch (err) {
      registrar.reset();
      throw err;
    }
    try {
      await awaitReceipt(tx);
      return { txHash: tx.hash };
    } catch (err) {
      registrar.reset();
      // Added to the error as thrown: its message and type stay what callers already read.
      if (err !== null && typeof err === 'object') Object.assign(err, { txHash: tx.hash });
      throw err;
    }
  };

  /**
   * Mint through the Issuer; a `depositRef` already used is done, not failed.
   *
   * Asked of the contract rather than read from the error: sends carry a
   * fixed gas limit, so a revert is mined and its receipt has no reason.
   */
  const issueUnder = async (
    to: string, amount: bigint, origin: string, depositRef: string,
  ): Promise<{ txHash: string | null }> => {
    const iss = issuerContract();
    if ((await iss.depositUsed(depositRef)) as boolean) return { txHash: null };
    try {
      return await send(() =>
        iss.issue(cfg.token, to, amount, origin, depositRef, GAS_CALL) as Promise<ethers.ContractTransactionResponse>,
      );
    } catch (e) {
      if ((await iss.depositUsed(depositRef)) as boolean) return { txHash: null };
      throw e;
    }
  };

  return {
    escrowAddress: cfg.escrow,
    tokenAddress: cfg.token,
    chainId,
    // A second connect() would put a second nonce counter on the relay key:
    // two counters on one account is the stranded-nonce failure described on
    // `registrar`.
    withToken: (t) => bind({ ...cfg, token: t }, provider, registrar),

    createDeal: (a) =>
      send(() => (a.pq
        ? escrow.createHybrid(
          a.dealId, a.buyer, a.seller, a.platform, cfg.token,
          a.total, a.buffer, a.fee, a.deadline, a.contentHash, a.commitments, a.content,
          a.pq.scheme, a.pq.commitments, GAS_CREATE_HYBRID,
        )
        : escrow.create(
          a.dealId, a.buyer, a.seller, a.platform, cfg.token,
          a.total, a.buffer, a.fee, a.deadline, a.contentHash, a.commitments, a.content,
          GAS_CREATE,
        )) as Promise<ethers.ContractTransactionResponse>),

    /**
     * `fund` moves the buyer's tokens, so it must be sent by whoever holds
     * them -- the escrow pulls with `transferFrom` and the allowance has to be
     * the funder's. This is the one call the platform cannot relay, and the
     * signer is a parameter rather than the registrar to make that visible.
     */
    fundFrom: async (dealId, funder) => {
      // TWO transactions from one account, and the second one's nonce is read
      // from MINED state rather than from a cache or the node's pending view.
      //
      // Both shortcuts were tried and both stall. A plain `Wallet` re-asks the
      // node for `eth_getTransactionCount(pending)` before each send, and
      // Besu's answer can still be the pre-receipt value even though the
      // receipt for `approve` is already in hand -- so `fund` is signed with
      // the nonce `approve` used. A `NonceManager` caches instead, which moves
      // the same problem rather than removing it. Either way the duplicate is
      // dropped by the pool rather than rejected, and the caller waits on a
      // receipt that cannot come: an indefinite hang with no error, which is
      // exactly how this surfaced.
      //
      // `latest` is the fix, not `pending`. `approve` has been mined -- its
      // receipt was awaited on the line above -- so the mined count already
      // includes it and cannot include anything that is merely queued.
      const address = await funder.getAddress();
      const asFunder = escrow.connect(funder) as ethers.Contract;
      const erc20 = token.connect(funder) as ethers.Contract;
      const deal = await readDealVia(escrow, dealId);

      // The price AND the guaranty fund: `fund` pulls both in one transfer.
      // Read from the deal rather than passed in, so the approval is exactly
      // what the escrow will take -- an approval for `total` alone would make
      // `fund` revert, and one computed here independently could drift from
      // the buffer the deal was actually created with.
      const approveTx = (await erc20.approve(
        cfg.escrow, deal.total + deal.buffer, GAS_CALL,
      )) as ethers.ContractTransactionResponse;
      await awaitReceipt(approveTx);

      const nonce = await provider.getTransactionCount(address, 'latest');
      const tx = (await asFunder.fund(dealId, {
        ...GAS_CALL, nonce,
      })) as ethers.ContractTransactionResponse;
      await awaitReceipt(tx);
      return { txHash: tx.hash };
    },

    permitAndFund: async (dealId, owner, deadline, signature) => {
      // The amount is read from the deal, never passed in: the permit must be
      // for exactly what `fund` will pull, and the buyer signed that figure.
      const deal = await readDealVia(escrow, dealId);
      if (ethers.getAddress(owner) !== ethers.getAddress(deal.buyer)) {
        throw new Error('the permit must come from the deal\'s buyer address');
      }
      const sig = ethers.Signature.from(signature);
      await send(() =>
        asRegistrar.permit(
          owner, cfg.escrow, deal.total + deal.buffer, deadline, sig.v, sig.r, sig.s, GAS_CALL,
        ) as Promise<ethers.ContractTransactionResponse>,
      );
      return send(() => escrow.fund(dealId, GAS_CALL) as Promise<ethers.ContractTransactionResponse>);
    },

    chargeBuffer: (dealId, to, amount, nonce, sigs) =>
      send(() =>
        escrow.chargeBuffer(dealId, to, amount, nonce, sigs, gasForSignatures(GAS_CALL, sigs)) as Promise<ethers.ContractTransactionResponse>,
      ),

    permitAndTopUp: async (dealId, owner, amount, permitDeadline, permitSignature, nonce, topUpSignature) => {
      // As permitAndFund: the permit must come from the deal's own buyer
      // address, the one the escrow pulls from.
      const deal = await readDealVia(escrow, dealId);
      if (ethers.getAddress(owner) !== ethers.getAddress(deal.buyer)) {
        throw new Error('the permit must come from the deal\'s buyer address');
      }
      const sig = ethers.Signature.from(permitSignature);
      await send(() =>
        asRegistrar.permit(
          owner, cfg.escrow, amount, permitDeadline, sig.v, sig.r, sig.s, GAS_CALL,
        ) as Promise<ethers.ContractTransactionResponse>,
      );
      return send(() =>
        escrow.topUpBuffer(dealId, amount, nonce, topUpSignature, gasForSignatures(GAS_CALL, [topUpSignature])) as Promise<ethers.ContractTransactionResponse>,
      );
    },

    refundDeal: (dealId, nonce, sigs) =>
      send(() => escrow.refund(dealId, nonce, sigs, gasForSignatures(GAS_CALL, sigs)) as Promise<ethers.ContractTransactionResponse>),

    cancelDeal: (dealId) =>
      send(() => escrow.cancel(dealId, GAS_CALL) as Promise<ethers.ContractTransactionResponse>),

    attestShareDestroyed: (dealId, nonce, signature) =>
      send(() => escrow.attestShareDestroyed(dealId, nonce, signature, gasForSignatures(GAS_CALL, [signature])) as Promise<ethers.ContractTransactionResponse>),

    purgeDeal: (dealId) =>
      send(() => escrow.purge(dealId, GAS_PURGE) as Promise<ethers.ContractTransactionResponse>),

    devnetIssue: async (to, amount, depositRef) => {
      if ((await chainId()) !== DEVNET_CHAIN_ID) {
        throw new Error(`test money is issued on the devnet (${DEVNET_CHAIN_ID}) only`);
      }
      return issueUnder(to, amount, DEVNET_TEST_ORIGIN, depositRef);
    },

    issueDeposit: (to, amount, origin, depositRef) => {
      if (origin === DEVNET_TEST_ORIGIN) throw new Error('a real deposit cannot be minted as test money');
      return issueUnder(to, amount, origin, depositRef);
    },

    redeemWithPermit: async (owner, amount, origin, redemptionRef, deadline, signature, permitValue = amount) => {
      const iss = issuerContract();
      if ((await iss.redemptionUsed(redemptionRef)) as boolean) return { txHash: null };
      // A crash between the permit and the burn leaves the allowance in
      // place and the permit's nonce spent, so the retry burns without it.
      const allowance = (await token.allowance(owner, cfg.issuer)) as bigint;
      if (allowance < amount) {
        const sig = ethers.Signature.from(signature);
        await send(() =>
          asRegistrar.permit(owner, cfg.issuer, permitValue, deadline, sig.v, sig.r, sig.s, GAS_CALL) as Promise<ethers.ContractTransactionResponse>,
        );
      }
      try {
        return await send(() =>
          iss.redeem(cfg.token, owner, amount, origin, redemptionRef, GAS_CALL) as Promise<ethers.ContractTransactionResponse>,
        );
      } catch (e) {
        if ((await iss.redemptionUsed(redemptionRef)) as boolean) return { txHash: null };
        throw e;
      }
    },

    redemptionDone: async (redemptionRef) => (await issuerContract().redemptionUsed(redemptionRef)) as boolean,

    backing: async (origin) => (await issuerContract().backing(cfg.token, origin)) as bigint,

    activateDeal: (dealId, nonce, sigs) =>
      send(() => escrow.activate(dealId, nonce, sigs, gasForSignatures(GAS_CALL, sigs)) as Promise<ethers.ContractTransactionResponse>),

    releaseTo: (dealId, to, amount, nonce, sigs) =>
      send(() =>
        escrow.release(dealId, to, amount, nonce, sigs, gasForSignatures(GAS_CALL, sigs)) as Promise<ethers.ContractTransactionResponse>,
      ),

    readDeal: (dealId) => readDealVia(escrow, dealId),

    tokenBalance: async (who) => (await token.balanceOf(who)) as bigint,

    tokenDecimals: async () => {
      // Read, never assumed. Stellar's seven decimals are baked into
      // @settlx/settlement; MirrorToken carries its own and this must follow it.
      if (cachedDecimals === undefined) cachedDecimals = Number(await token.decimals());
      return cachedDecimals;
    },

    activateDigest: async (dealId, nonce) =>
      activatePayload(await chainId(), cfg.escrow, dealId, nonce),

    releaseDigest: async (dealId, to, amount, nonce) =>
      releasePayload(await chainId(), cfg.escrow, dealId, to, amount, nonce),

    refundDigest: async (dealId, nonce) => refundPayload(await chainId(), cfg.escrow, dealId, nonce),
    destroyDigest: async (dealId, nonce) => destroyPayload(await chainId(), cfg.escrow, dealId, nonce),

    chargeBufferDigest: async (dealId, to, amount, nonce) =>
      chargeBufferPayload(await chainId(), cfg.escrow, dealId, to, amount, nonce),

    topUpBufferDigest: async (dealId, amount, nonce) =>
      topUpBufferPayload(await chainId(), cfg.escrow, dealId, amount, nonce),

    // The escrow refuses these tables too; refused here, one never costs a transaction.
    setRider: async (dealId, payee, nonces, amounts, nonce, sig) => {
      assertRiderTable(payee, nonces, amounts);
      return send(() => escrow.setRider(dealId, payee, nonces, amounts, nonce, sig, isHybridSignature(sig) ? gasForHybridRider(nonces.length) : gasForRider(nonces.length)) as Promise<ethers.ContractTransactionResponse>);
    },

    pqBindingOf: async (dealId) => {
      const r = await escrow.pqBindingOf(dealId);
      return { verifier: r[0] as string, commitments: [...r[1]].map(String) as [string, string, string] };
    },

    riderOf: async (dealId) => {
      const r = await escrow.riderOf(dealId);
      return { payee: r[0] as string, outstanding: r[1] as bigint, nonces: [...r[2]].map((x) => BigInt(x)), amounts: [...r[3]].map((x) => BigInt(x)) };
    },

    carveOut: async (dealId, nonce) => (await escrow.carveOut(dealId, nonce)) as bigint,

    riderDigest: async (dealId, payee, tableHash, nonce) => riderPayload(await chainId(), cfg.escrow, dealId, payee, tableHash, nonce),

    nonceUsed: async (dealId, op, nonce) => {
      // Thrown on, not asked: an unknown tag would read false for a step that landed.
      if (!Object.prototype.hasOwnProperty.call(ESCROW_OP, op)) throw new Error(`no nonce domain for operation ${String(op)}`);
      return (await escrow.nonceUsed(dealId, ESCROW_OP[op], nonce)) as boolean;
    },

    chargeOf: (dealId, nonce) => findCharge(provider, cfg.escrow, dealId, nonce),

    permitDigest: async (owner, value, deadline) =>
      permitPayload(
        await chainId(), cfg.token, await tokenName(),
        owner, cfg.escrow, value, (await token.nonces(owner)) as bigint, deadline,
      ),

    redeemPermitDigest: async (owner, value, deadline) => {
      if (!cfg.issuer) throw new Error('no Issuer configured');
      return permitPayload(
        await chainId(), cfg.token, await tokenName(),
        owner, cfg.issuer, value, (await token.nonces(owner)) as bigint, deadline,
      );
    },
  };
}

async function readDealVia(escrow: ethers.Contract, dealId: string): Promise<DealState> {
  const d = await escrow.getDeal(dealId);
  const index = Number(d.state);
  const name = STATES[index];
  if (name === undefined) {
    // A state the contract knows and this package does not. Reporting it as
    // "None" would say the deal does not exist, which is the most misleading
    // answer available.
    throw new Error(
      `DealEscrow returned state ${index}, which this adapter does not know. ` +
        `The deployed contract is ahead of services/securex/src/escrow.ts.`,
    );
  }
  return {
    buyer: d.buyer, seller: d.seller, platform: d.platform, token: d.token,
    total: d.total, released: d.released,
    buffer: d.buffer, fee: d.fee, bufferSpent: d.bufferSpent,
    deadline: d.deadline,
    state: name, contentHash: d.contentHash,
  };
}
