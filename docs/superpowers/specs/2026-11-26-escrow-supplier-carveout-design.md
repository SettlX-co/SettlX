# The supplier's carve-out, paid by the escrow: design

Date: 2026-11-26. Branches: SettlX-rc `b2b-escrow-carveout` (from `trade-finance`); chain repo `D:/Sermium/private blockchain` (a new branch from `reserve-custody`). Devnet only: the new escrow is deployed fresh and orphans every deal on the old one, which is accepted.

This spec closes Mainnet-Readiness item **B6**. It is the final fix, not a patch: the collection-time split it replaces is removed.

---

## 1. The issue

In a back-to-back sale the escrow (`DealEscrow`, chain repo `contracts/DealEscrow.sol`) can pay only the buyer or the seller of the deal: `release` requires `to == buyer || to == seller`. So each released sale milestone lands **whole** on the trader's deal address (the sale's seller seat), the supplier's share included. SettlX then splits it within seconds (`b2b/sale-split.ts`, `b2b/account-split.ts`, the public and fiat passes): the supplier's DUE rows first, then the trader.

Between the release and the collection, the supplier's money sits on an address whose key the trader holds. For that moment it is under the trader's control, not the escrow's.

Today the trader has no network path to move it: no SecureX node is reachable outside the platform, the deal-address withdrawal route refuses a linked sale's seller (`B2B_SALE_WITHDRAWAL_REFUSED`), and the return permit payload is built by the server. So it is not exploitable in practice. But the supplier's protection rests on SettlX's code and network setup, not on the contract. Every other money movement is different: there, the contract decides who is paid. And SettlX only **detects** a diversion (the platform audit `B2B_TRANCHE_DIVERTED`). There is no remedy.

## 2. The fix in one paragraph

The escrow learns, before the sale is funded, that part of each seller release belongs to someone else. A per-deal **rider** names a payee (SettlX's collection address, the hot wallet) and a table `release nonce -> carve-out amount`. The trader approves it once, with one EIP-712 signature, when accepting the sale. When the escrow releases a milestone to the seller under a nonce that carries a carve-out `c`, it pays `c` to the payee and `amount - c` to the seller, in the same transaction. The release signature and the release path do not change. From then on the trader's key never holds the supplier's money, and the split is enforced by the contract. SettlX pays the supplier from the hot wallet as soon as it records the release, and the sale's seller address is collected like any other seller's.

## 3. Decisions, with reasons

The controller's design (rider, setRider authority, invariant, collection-address payee, engine and web flow, removal list) is taken as given. Every refinement below is recorded with its reason.

| # | Decision | Reason |
|---|---|---|
| D1 | `setRider` is allowed while the deal is **Created or Funded** (not Created only). | `fund` is permissionless (anyone may call it once the buyer's allowance is there). A rider confined to Created could be pre-empted by a funding, leaving a linked sale with no rider. What matters is that the rider exists before any release, and releases need Active, which needs activation. The engine additionally refuses to fund a linked sale without its rider (D9). |
| D2 | `setRider` takes an explicit `uint256 nonce` (the ApproveRider nonce) besides the controller's arguments: `setRider(dealId, payee, nonces[], amounts[], nonce, sig)`. | The typed data `ApproveRider(dealId,payee,tableHash,nonce)` carries a nonce, and the contract must know it to rebuild the digest and spend it in its own domain. The engine always uses `NONCE.rider = 1n`. |
| D3 | Events carry no amount and no address: `RiderSet(bytes32 indexed dealId)` and `CarveOutPaid(bytes32 indexed dealId, uint256 nonce)`. | `DealEscrow`'s events deliberately name nobody and no amount ("WHAT THESE EVENTS DELIBERATELY NO LONGER SAY"). The controller's example event named the payee and the amount. The nonce is kept: it is already in the release calldata and says which milestone, nothing more. The amounts are read from storage (`riderOf`, `carveOut`) by whoever has RPC access, as every other amount is. |
| D4 | The invariant is stated as **`total - released >= outstanding` at all times**. Every release checks `released + amount + (outstanding - c) <= total`, with `c = 0` when its nonce has no carve-out. | This is the controller's rule ("released + amount <= total - outstanding" for a release without a carve-out), extended to releases **with** one. Without the extension, a carve-out release could take an amount that eats into the **other** milestones' reserved carve-outs. |
| D5 | A release under a nonce with a carve-out also requires `to == seller` and `amount >= c`. A release to the **buyer** is still allowed under a nonce without a carve-out, within `total - outstanding`. | This is the controller's rule. The consequence is recorded: once a rider is set, the buyer can get back money reserved for the supplier only through `refund` (all that is not released), never through a release. |
| D6 | `refund` sets `outstanding = 0` (and returns `total - released` to the buyer, as before). The carve-out table stays until `purge`. | "Sale refunded -> the supplier's unreleased amounts are not paid" stays true. A zero `outstanding` makes `riderOf` say that nothing is reserved any more. The table stays as the record of what was agreed, until the purge blanks it. |
| D7 | `purge` deletes the payee, `outstanding`, each carve-out and the nonce list. To do so, the contract keeps the nonce list (`_riderNonces`). | `purge` exists to remove every cleartext amount from storage. A carve-out left behind would state the supplier's price forever. |
| D8 | `requestRotation` and `executeRotation` refuse a new party equal to the rider's payee (`"aliases a party"`). `setRider` refuses a payee equal to the current buyer or seller. | The rider is bound to the deal id, not to an address: a rotated seller still receives `amount - c`, and the payee still receives `c`. But a seller rotated onto the payee would make the two shares go to one address, which defeats the purpose of the split. |
| D9 | The engine sets the rider **inside `SecurexSettlement.fund`**, just before the funding, through an idempotent `ensureRider`. It reads `riderOf`; if no rider is set, it sends `setRider`; then it checks that the payee and the table on chain are exactly the expected ones. Any mismatch stops the funding (fail closed). `provision` (create) is unchanged. | This is "right after create, before fund", and it is also retried on every finalise attempt: a crash between create and setRider is repaired by the next finalisation, and no linked sale is ever funded without its rider. Putting it in `provision` would not be retried, because `provisionEscrow` returns early once the escrow id is stored. |
| D10 | Proof that a carve-out was paid is **chain state**, not logs: the release nonce is spent (`nonceUsed(deal, RELEASE, NONCE.release(seq))`), and `carveOut(deal, nonce)` equals the DUE row's amount, and `riderOf(deal).payee` is the hot wallet. When all three hold, the contract guarantees the carve-out was transferred to the payee in that release. | The proof works the same way for both release routes, for the operator's record-release route (it needs no transaction hash), and for a retry pass. It is not affected by log reordering or lag. `CarveOutPaid` is still emitted, for humans and indexers. |
| D11 | The supplier payment's reference is `carveout:<escrowDealId>:<releaseNonce>` (the `collect_ref` of a WALLET withdrawal or WIRE order, and the payout row's `collect_ref`). An ACCOUNT credit keeps its ledger ref `b2b:<payoutRowId>`, and its `tx` is null (final review M1: the release hash, which the end buyer sees on their milestone, would tie the two deals together; a supplier wire order's `collect_tx` is the carve-out reference for the same reason). | `(escrow deal id, release nonce)` names one release exactly: a nonce is spent once per deal. Unlike the release transaction hash, it is known without reading a receipt. The unique `collect_ref` constraints on withdrawals and wire orders make a second write a no-op. |
| D12 | Supplier payment runs (a) right after `markMilestoneReleased`, best effort, from `recordMilestoneReleased`, and (b) every rails pass, for every DUE row (`payDueSuppliers`). | (a) The tokens are already in the hot wallet, so the supplier is paid at once. (b) A crash, a chain read that fails, or a supplier wire account that is not ready is repaired without an operator. One transaction per row, on the locked row, so (a) and (b) never pay twice. |
| D13 | The release-unrecorded alarm is **kept, re-derived on nonces**: `b2b/unrecorded.ts` reads, for each sale with an ACTIVE or CLOSED link, the release nonce of every milestone not RELEASED in the database. After `RELEASE_UNRECORDED_PASSES` (20) passes it raises `B2B_RELEASE_UNRECORDED {saleDealId, seq}` on the platform log, once (`platformAuditHas`). The operator's record-release route answers it. | The guard protected against a crash between a release on chain and its bookkeeping. That can still happen, and now the cost is that the supplier's carve-out sits unattributed in the hot wallet and the purchase never completes. The old log-scanning chain-ahead guard (`released.ts`) existed for the split; the nonce read does the same job with no log cursor. CLOSED links are watched too: a release lands, its bookkeeping is lost, then the sale is refunded and its link CLOSED; ACTIVE-only would miss it, and the purchase eraser would wait forever with no alarm. |
| D14 | The purchase eraser waits while a release of its sale is on chain but not recorded (`saleReleaseUnrecorded`, the same nonce read, failing closed). It no longer waits for the trader's sale address to close (`saleAddressOpen` is removed). | A refunded sale's purchase could otherwise be erased with a carve-out still unattributed, which would strand the supplier's money. The trader's address no longer matters to the supplier. |
| D15 | `B2B_SALE_WITHDRAWAL_REFUSED` and `B2B_RETURN_PERMIT_REQUIRED` are **kept**. Their reason changes (code comment, server message, five locales): the trader is paid by SettlX's collection, so that the trader's amounts never enter the sale's history, which the end buyer reads. | Neither refusal is needed for custody any more. But a withdrawal from the sale address would write the trader's amount into the sale's audit trail, and tranche minus that amount is the supplier's price. Keeping one path out (the collection) keeps the privacy rule simple. Removing them would gain nothing. |
| D16 | Money events about the **seller** of a back-to-back sale go to the **platform log** (`dealId` null, payload `saleDealId`): `PUBLIC_PAYOUT_QUEUED`, `PUBLIC_PAYOUT_BLOCKED`, `PUBLIC_COLLECT_CONFLICT`, `FIAT_PAYOUT_QUEUED`, `FIAT_WIRE_DUST_KEPT`, `FIAT_COLLECT_CONFLICT`, `FIAT_WIRE_BURNED`, `FIAT_WIRE_REISSUED`, `FIAT_WIRE_SENT`, `FIAT_WIRE_RETURNED`. One repository method, `recordPartyMoneyAudit(dealId, party, actor, type, payload)`, decides. | The split path deliberately wrote nothing to the sale's history ("tells the sale's history nothing of it"). Once the sale is collected like any other, the ordinary passes would write the trader's gross into the history the end buyer reads, and tranche minus gross is the supplier's price. The wire-order events of the trader's orders already leaked this before this change. That is a pre-existing gap, fixed here with the same rule. |
| D17 | The hot-wallet reconciliation's `b2bHeld` term becomes `b2bSupplierDue`: the sum of DUE supplier rows of non-FIAT sales. | Every DUE row is a carve-out already in the hot wallet (DUE rows are written only after the release is recorded) and not yet in any account, withdrawal or wire order. Without the term, the check would show a difference between a release and its payment. FIAT sales are left out, as before, because their tokens are not the USDC mirror's. |
| D18 | The rider is built from the **purchase milestones' `tranche_amount`** (`displayToBase(amount, decimals)` of the deal token), keyed by `NONCE.release(seq)`, sorted by seq. The DUE rows use the same conversion (`markMilestoneReleased`). | One source and one conversion, so a DUE row's amount equals its carve-out exactly. A mismatch is still checked at payment (D10): it raises `B2B_CARVEOUT_MISMATCH` on the platform log once, and the row is not paid. |
| D19 | The sign route `GET /v1/deals/:id/securex/sign/rider` answers the trader only (403 to anyone else). It returns the payload **and** the table (`payee`, `nonces`, `amounts`, `decimals`). The web refuses to sign unless `keccak256(abi.encode(nonces, amounts))` equals the payload's `tableHash`, the nonces are `100 + seq` of the sale's milestones, and the amounts equal the purchase amounts the trader sees. | The pattern of the top-up and inspection-fee signing: the browser never signs a figure it was not shown. The end buyer never reaches the table. |
| D20 | Accepting a linked sale without `riderSignature` is refused **409 `B2B_RIDER_SIGNATURE_REQUIRED`** (new code). A wrong signature is the existing 400 `SIGNATURE_INVALID`. With no hot wallet configured, the answer is 409 with a message only. | This is the controller's "new refusal code". The other two cases reuse what every signed step already answers. |
| D21 | Gas: `setRider` is sent with `gasLimit = 200_000 + 60_000 × entries`. `purgeDeal` is sent with a new `GAS_PURGE` (2,000,000). `release` stays on `GAS_CALL` (250,000); a contract test checks that a carve-out release which also settles and returns the buffer stays under 200,000. | Each rider entry costs two cold storage writes (about 46k gas). The purge clears up to 2 × 99 slots. SecureX charges no gas, and its block gas limit is far above these figures. The release must stay under the limit every relay already sends it with. |
| D22 | `MAX_RIDER_ENTRIES = 99`, and the table must be non-empty. | A SettlX deal has at most 99 milestones (`MAX_MILESTONE_SEQ`). An empty rider would be a no-op that still blocks setting a real one. |
| D23 | No reentrancy guard is added. `release`, `refund` and `setRider` follow checks-effects-interactions: every storage write (nonce, `released`, `outstanding`, state) happens before the first transfer. The release's state change to Settled moves **before** the transfers. | The token is the project's `MirrorToken` (OpenZeppelin ERC-20, no hooks). CEI is enough, and it keeps the contract's style. |
| D24 | Migration `0042_b2b_carveout.sql` drops `deal_links.b2b_held` and `deal_links.b2b_split_refs`. No new column. | Nothing reads them once the split is gone. `b2b_supplier_payouts.collect_ref` keeps its meaning (the reference the payment was written under). Devnet: no backfill. |

## 4. The contract

### 4.1 Storage, constants, events

```solidity
bytes32 public constant APPROVE_RIDER_TYPEHASH =
    keccak256("ApproveRider(bytes32 dealId,address payee,bytes32 tableHash,uint256 nonce)");
uint256 public constant MAX_RIDER_ENTRIES = 99;

struct Rider { address payee; uint256 outstanding; }
mapping(bytes32 => Rider) private _riders;
mapping(bytes32 => uint256[]) private _riderNonces;
mapping(bytes32 => mapping(uint256 => uint256)) private _carveOuts;

event RiderSet(bytes32 indexed dealId);
event CarveOutPaid(bytes32 indexed dealId, uint256 nonce);
```

The doc comment above the typehashes changes from "The nine are distinct" to "The ten are distinct". `APPROVE_RIDER_TYPEHASH` is the tenth nonce domain.

### 4.2 `setRider(dealId, payee, nonces[], amounts[], nonce, sig)`

`REGISTRAR_ROLE` only. In order:

1. State is Created or Funded (D1).
2. No rider is set yet (`_riders[dealId].payee == 0`).
3. `payee != 0`, `payee != buyer`, `payee != seller` (`"bad payee"`).
4. `nonces.length == amounts.length`.
5. `1 <= nonces.length <= 99`.
6. The ApproveRider nonce is spent in its own domain.
7. The signature recovers to `d.seller` over `ApproveRider(dealId, payee, keccak256(abi.encode(nonces, amounts)), nonce)` (`"seller must authorise"`).
8. For each entry: the amount is above zero; the nonce has no carve-out yet (`"duplicate nonce"`); store the amount.
9. `sum(amounts) <= total` (`"exceeds total"`).
10. Store the nonce list, the payee, and `outstanding = sum`.
11. Emit `RiderSet`.

The end buyer neither signs nor sees the rider. It only divides the seller's own proceeds, and the buyer's money is moved by exactly the same releases and refunds as before.

### 4.3 `release` with a rider

```
require(state Active or Disputed); require(to is buyer or seller); require(amount > 0);
consume Release nonce;
c = _carveOuts[dealId][nonce]                       // 0 without a rider or a carve-out under this nonce
if c > 0: require(to == seller, "carve-out pays the seller"); require(amount >= c, "below carve-out")
reservedAfter = outstanding - c
require(released + amount + reservedAfter <= total, "exceeds total")
quorum (unchanged: platform excluded after the deadline)
released += amount; outstanding = reservedAfter
settles = (released == total); if settles: state = Settled
if c > 0: transfer c to payee
if amount > c: transfer amount - c to `to`
if c > 0: emit CarveOutPaid(dealId, nonce)
emit Released(dealId); if settles: emit Settled; return the unspent buffer to the buyer
```

The nonce is now spent before the arithmetic. A replayed carve-out nonce therefore reverts "nonce used" instead of underflowing `outstanding - c`.

### 4.4 Invariants and edge cases

| Case | What holds |
|---|---|
| **I1 reservation** | `total - released >= outstanding` after every call. True at `setRider` (`released = 0`, `sum <= total`). Kept by every release (D4). `refund` makes `released = total` and `outstanding = 0`. |
| **I2 each carve-out paid at most once** | A carve-out is paid only under its release nonce, and a nonce is spent once per deal. `outstanding` goes down by exactly `c`, once. |
| **I3 conservation** | Tokens leaving the escrow for the price = `released`. The payee receives the sum of the carve-outs paid; the seller (or the buyer) receives the rest. The buffer moves only as before. |
| **Settlement** | `released == total` forces `reservedAfter == 0` (I1). A deal cannot settle while a carve-out is unpaid. |
| **Made-up nonce** | A release under a nonce with no carve-out (to the seller or the buyer) is limited to `total - outstanding - released`. It can never reach reserved supplier money. |
| **Dispute** | Disputed allows releases exactly as Active does. Same rules. A ruling for the buyer goes through `refund`, or a release to the buyer within the unreserved part (D5). |
| **After the deadline** | Buyer and seller release without the platform. A carve-out nonce still pays the payee. A made-up nonce is still bounded by I1. Buyer and seller can refund together, as before, and that returns the unpaid carve-outs to the buyer. That is the existing "sale refunded" rule. A buyer and trader colluding to refund after delivery is a commercial risk of back-to-back trading, not of this contract (§9). |
| **Rotation** | The rider is keyed by deal id. A rotated seller receives `amount - c`. A rotated buyer changes nothing. Rotation onto the payee is refused (D8). `setRider` checks the signature against the seller at the time it runs. |
| **Cancel** | Created to Refunded: nothing moved, and the rider stays until purge. |
| **Fee and buffer** | Unchanged. `activate` pays the fee out of the buffer. `chargeBuffer` and `topUpBuffer` touch only the buffer. `_returnBuffer` runs on settle and refund as before. |
| **Shred and purge** | Attestation is unchanged. `purge` also deletes the rider (D7). `partyUsed` never includes the payee: it is not a party. |
| **Rounding** | None in the contract: carve-outs are exact base units chosen off chain. The engine's purchase amounts are at most the sale tranche per milestone (`checkAmounts`), and the tranche is `trancheOf` (rounded down, the last milestone takes the remainder). So `c <= amount` holds for every release the engine signs. |
| **Reentrancy** | CEI throughout (D23). |

### 4.5 Views

- `riderOf(dealId) returns (address payee, uint256 outstanding, uint256[] nonces, uint256[] amounts)`.
- `carveOut(dealId, nonce) returns (uint256)`. Still readable after the carve-out is paid, until purge.

`getDeal` is unchanged, so `scripts/upgrade-escrow.ts`'s `SHAPES` list does not change. Its "new build" probe adds `riderOf(ZeroHash)`.

## 5. Engine and web

### 5.1 Signing (trader, at sale acceptance)

- `SecurexAction` gains `{ kind: 'rider' }`. `parseAction('rider')` parses it, `actionName` names it `'rider'`, and `NONCE.rider = 1n`.
- `payloadFor(env, deal, {kind:'rider'}, { rider })` builds `riderPayload(chainId, escrow, chainDealId(id), rider.payee, riderTableHash(rider.nonces, rider.amounts), NONCE.rider)`. Without `extra.rider` it throws.
- `b2b/carve-out.ts riderTable(purchaseMilestones, decimals, payee)` builds the table from the purchase (D18). Server helper `riderTableOf(sale)`: the live link, the purchase's milestones, the deal token's decimals, `hotWallet().address`.
- `GET /v1/deals/:id/securex/sign/rider`: SELLER of a sale with a live link only (D19).
- `POST /v1/deals/:id/accept` on a linked sale: after the activate signature and before the permit gate, `riderSignature` is required (D20). It is checked by `checkApprovalSignature` with `extra.rider`, and stored as action `'rider'`, party SELLER.
- Web: `signRider(dealId, purchaseAmounts)` in `securex-sign.ts` verifies the table (D19). `DealDetail.submitAccept` sends `riderSignature` when the sale is back-to-back and the viewer is its seller.

### 5.2 Provisioning (D9)

`SettlementDeps.riderPlan?(deal): Promise<RiderPlan | null>` returns `{ payee, nonces, amounts, signature }` for a sale with a live link, and null otherwise. It throws when the trader's rider signature is missing, or does not verify against the table rebuilt now (the trader signs the carve-out again on the sale's page, §10).

`SecurexSettlement.fund` calls `ensureRider` first:

1. Read `riderOf`.
2. If the payee is zero, `setRider` and read again.
3. Require payee and table equal, else throw `RiderMismatchError`. Nothing is funded.

Once set, the platform log gets `B2B_RIDER_SET {saleDealId, txHash}`.

### 5.3 Paying the supplier (D10 to D12)

`b2b/supplier-pay.ts`:

- `paySupplierRow(d, saleDealId, seq)`:
  1. Read the pay context (link, channel, supplier stamp, sale escrow id, the DUE row and its release tx).
  2. Read the chain proof.
  3. For WALLET: compute the redemption. For WIRE: compute the account problem.
  4. Call `repo.paySupplierRow`. In one transaction, on the locked link and row: check the row is still DUE, write by channel through the existing writer, mark the row PAID (`ref`, `collect_ref`, `paid_at`), mark the purchase milestone PAID, and complete the purchase if the sale is COMPLETED and every purchase milestone is PAID.
  5. Write `B2B_CARVE_OUT_PAID` on the platform log.
- `payDueSuppliers(d)`: every sale with a DUE row; one failure does not stop the others.
- Channel writers: `b2b/writers.ts supplierWriter` (ACCOUNT credit `B2B_SUPPLIER`, WALLET withdrawal purpose `B2B_SUPPLIER`, WIRE order party `SUPPLIER`), adapted to the pay context and the reference of D11. The three trader writers are removed.
- `recordMilestoneReleased` gains the dep `paySupplier(dealId, seq)`, called after `markMilestoneReleased`. A failure is warned, and the pass retries.
- `railsTick` runs `payDueSuppliers` before the accounts pass, then `watchUnrecordedReleases` (D13).

### 5.4 Collection

A linked sale's seller address is now collected like any seller's: the account sweep credits `DEAL_RETURN`, the public pass queues `PUBLIC_PAYOUT`, the fiat pass orders the trader's wire. Every cross-deal guard those passes already have stays in force: `publicCollectRefsAmong`, `collectRefOwner`, and the `dealReturnRefsAmong` alarms. So do the loan rules (only the buyer's returns repay a loan). Money events for the sale's seller go to the platform log (D16).

### 5.5 Record-release (operator) route

Kept: `POST /v1/admin/deals/:id/milestones/:seq/record-release`. It keeps the already-RELEASED check, the nonce proof (`B2B_RELEASE_NOT_ON_CHAIN`), the transaction proof (`b2b/release-proof.ts`, `B2B_RELEASE_TX_MISMATCH`), the step-up, `recordRelease` and the audit. The released-to-seller sum check is removed: it read the split's log cursor, and the nonce plus the receipt already prove the milestone. The audit payload drops `chainReleased`/`dbReleased`. Recording the release now also pays the supplier (5.3).

### 5.6 Erasure

- `owedBeforeErase`:
  - the `held` line and `saleAddressOpen` are removed;
  - "a back-to-back supplier payout is still due" stays;
  - "its back-to-back purchase is not erased yet" (a sale waits while any link of it exists) stays.
- `OwedBeforeErase.links` loses `held`. `pairLinksForErase` loses the column, and `saleAddressOpenForErase` is removed.
- `eraseClosedPurchases` gains `saleReleaseUnrecorded(purchaseId)` (D14).

## 6. Removed and kept

### 6.1 Removed (with tests)

| What | Why it existed |
|---|---|
| `b2b/sale-split.ts` (`splitLinkedSale`, `watchUnrecorded`, the in-memory alarm maps), `b2b/account-split.ts`, `b2b/fake-port.fixture.ts` | Collecting the trader's address and splitting each transfer. |
| `b2b/released.ts` (released-to-seller log cursor, `readSaleChainView`, `liveSaleChain`) | The chain-ahead guard of the split: never pay the trader while a release was not yet a DUE row. |
| `b2b/live.ts` (`liveSaleSplitChain`, `liveSaleSplitRepo`) | The split's wiring. Its `releaseUnrecordedAlarm` logic moves to `b2b/unrecorded.ts`. |
| `b2b/split.ts` (`allocate`, `collectDecision`, `releasedInDb`, `SplitContext`, `B2bSplitPort`, `supplierCollectRef`) | The split's arithmetic. `DueRow` moves to `b2b/supplier-pay.ts`. |
| `b2b/writers.ts` `accountTraderWriter`, `publicTraderWriter`, `wireTraderWriter` | The trader's part of a split. The ordinary passes pay the trader now. |
| `deal.repository.ts` `b2bSplitContext`, `splitCollection`, `b2bHeldInHotWallet`, `saleAddressOpenForErase`, and `held` in `pairLinksForErase` | The split's bookkeeping. |
| `deal_links.b2b_held`, `deal_links.b2b_split_refs` (migration 0042) | Held money and split idempotency. |
| The `b2b_role === 'SALE'` branches in `accounts/sweep.ts`, `rails/public-payouts.ts`, `fiat/payouts.ts`, and the `b2b` deps in `rails/runtime.ts` and `fiat/runtime.ts` | Keeping the trader's address out of the ordinary payment paths. |
| The `B2B_TRANCHE_DIVERTED` audit and its alarm | Detecting the trader-key window, which no longer exists. |
| The chain-ahead `CHAIN_AHEAD` hold and `B2B_SPLIT` audit | Split only. |
| The record-release route's released-to-seller check, and the `releasedToSeller` route dep | It read the split's cursor. |

### 6.2 Kept (reused or re-derived)

- `deal_links`, `b2b_supplier_payouts` (DUE to PAID), the three supplier channel writers.
- `markMilestoneReleased` (DUE rows at release), purchase completion (`completePurchaseIfPaidInTx`, `completePurchaseOfSale`).
- The refund close and the repair passes.
- The visibility rules (`b2bExtras`, `hidesSellerMoney`), the fee rules.
- The record-release route (5.5).
- `B2B_RELEASE_UNRECORDED`, re-derived (D13).
- `B2B_SALE_WITHDRAWAL_REFUSED` and `B2B_RETURN_PERMIT_REQUIRED`, re-reasoned (D15).
- Erasure rules (5.6).
- The public-payout guards against a collection another deal holds, and the loan rules.
- `isPublicPurpose('B2B_SUPPLIER')`, `publicPayoutsInHotWallet` counting B2B_SUPPLIER rows in flight, and the reserve rows counting supplier payouts.

## 7. Loans

- A financed sale's loan is the end buyer's. It is repaid only from the buyer's returns:
  - the sweep credits a seller (the trader) as `DEAL_RETURN` with no loan repayment;
  - the public pass repays only for party BUYER.
- The carve-out arrives from the escrow, not from a deal address, so `loans/waiting.ts` (transfers from deal addresses into the hot wallet) never counts it.
- The cross-deal guards on `collectRef` stay in the ordinary paths. They were duplicated in the split (`heldElsewhere`) and are no longer needed there.
- `LOAN_NOT_FOR_PURCHASE` stays.
- Scenario D of `e2e-loans.ts` checks that no `LOAN_REPAY` is written outside the buyer, and that the refund repays the loan only from the end buyer's money.

## 8. Tests

- **Contract (hardhat):**
  - `test/DealEscrow.rider.test.ts`: every rule of §4.2 to §4.4, one test each, including rotation, purge, refund, dispute, post-deadline, made-up nonce, settle and gas.
  - `test/DealEscrow.rider.property.test.ts`: seeded random sequences of releases and refunds against a model, checking I1 to I3 after every step.
  - `DealEscrow.nonces.test.ts`: ten domains.
  - `DealEscrow.privacy.test.ts`: the rider's events carry no amount and no address.
- **securex service:** the typed-data drift check against `@securex/core`; `riderTableHash` equals the contract's `abi.encode`; the client's new calls.
- **Engine (jest):**
  - `carve-out.test.ts` (table, ref, proof refusals);
  - `supplier-pay.test.ts`;
  - `unrecorded.test.ts`;
  - `settlement.test.ts` (`ensureRider`);
  - `approvals.test.ts` (rider);
  - `milestone-released.test.ts` (`paySupplier`);
  - the repository guards (`paySupplierRow`, `b2bSupplierDueInHotWallet`, `recordPartyMoneyAudit`);
  - sweep, public-payouts and fiat/payouts: a linked sale's seller collected the ordinary way, with its money events on the platform log;
  - the eraser;
  - routes (record-release without the sum check);
  - error-code coverage.
  - Conservation at the engine level: across a run of `paySupplierRow`, the supplier receives each carve-out exactly once, whatever the order and however many retries.
- **E2E (devnet):** `e2e-b2b.ts` A to H and `e2e-loans.ts` D adapted. Each release's receipt shows escrow to hot wallet `c` and escrow to trader `tranche - c`, plus `CarveOutPaid`; the supplier row is PAID with `carveout:<deal>:<nonce>`; acceptance without the rider signature is refused `B2B_RIDER_SIGNATURE_REQUIRED`; the end buyer's audit trail holds no trader payout event.

## 9. Out of scope

- A remedy for a buyer and trader who collude to refund after the supplier delivered. The rider protects released money, not unreleased money (unchanged rule).
- Paying the supplier straight from the escrow to the supplier's own address. Suppliers have no SecureX address; they are paid by account credit, public wallet payout or wire. So the payee is SettlX's collection address (§10).
- Migrating deals from the old escrow (the devnet orphans them).
- The deck. The controller regenerates it separately.

## 10. Honest statement, and mainnet notes

- **What changes.** The trader's key never holds the supplier's money. The escrow, not SettlX's code, decides that each released milestone's carve-out goes to SettlX's collection address. Neither the trader, nor the end buyer, nor both together through a release, can redirect it. The only way it does not reach the supplier is a refund of an unreleased milestone, which returns it to the buyer.
- **What does not change.** The supplier still relies on SettlX for the last step, from the hot wallet to their account, wallet or bank, as every secure-mode account holder relies on SettlX for their balance. That is the same custody trust as the rest of the platform, now covered by the hot-wallet reconciliation (D17), not a key held by a counterparty.
- **Mainnet:**
  - The payee is the hot wallet address at acceptance. Rotating the hot wallet between a sale's acceptance and its funding makes `ensureRider` refuse the funding (fail closed). An accepted sale cannot be accepted again, so the trader signs the carve-out again on the sale's page (`POST /v1/deals/:id/rider`: the sale ACCEPTED and not funded, its link LINKED, the signature checked against the table rebuilt now as at acceptance, audited `B2B_RIDER_RESIGNED` on the platform log); the next finalisation then sets the rider. This also repairs an escrow redeployed before funding. A drift that a new signature cannot cure (decimals that no longer match) still leaves cancelling as the only exit. A rider already on the escrow that no longer matches cannot be replaced (the escrow takes one rider), so that case stays `RiderMismatchError` for SettlX to settle.
  - Rotating it after funding leaves the carve-out going to the old address. The hot-wallet rotation runbook must keep the old key until every rider naming it is settled or refunded.
  - The carve-out amounts sit in escrow storage until purge, and in `setRider` calldata forever, exactly as `create`'s total and `release`'s amount already do. The confidentiality boundary is unchanged: no party has RPC access (ops/nginx/README.md).
  - The token's own `Transfer` logs show a rider release's carve-out (escrow to payee) and the seller's remainder (escrow to seller) as two separate amounts, which together give the supplier's price. D3 keeps the escrow's events clean, but not the token's. So no route, web view or payload may show a release receipt's token logs to the end buyer; any receipt check (Task 10) stays server-side or e2e-only.
- `docs/Mainnet-Readiness.md`: B6 becomes Done. D10 loses the back-to-back cursor half (the loans half stays). F5's note on B6 is updated.
