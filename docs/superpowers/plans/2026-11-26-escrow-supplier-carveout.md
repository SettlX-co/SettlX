# Escrow Supplier Carve-out Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `DealEscrow` pays each back-to-back supplier's share of a released sale milestone straight to SettlX's collection address (a per-deal "rider" the trader signs once), so the trader's key never holds the supplier's money, and the collection-time split in the engine is removed (spec: `docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md`, which governs).

**Architecture:** The chain repo's `DealEscrow` gains `setRider`, `riderOf`, `carveOut`, the `ApproveRider` typed data (the tenth nonce domain), and a release that pays a committed carve-out to the payee and the rest to the seller in one transaction. The securex service exposes them. The engine:

- has the trader sign `ApproveRider` at sale acceptance;
- sets the rider just before funding (`SecurexSettlement.ensureRider`);
- pays the supplier's DUE row from the hot wallet as soon as the release is recorded (`b2b/supplier-pay.ts`), proven by chain state;
- collects the sale's seller address like any seller's;
- deletes the split (`b2b/sale-split.ts`, `split.ts`, `released.ts`, `account-split.ts`, `live.ts`) and the held-money columns.

**Tech Stack:** Solidity 0.8.24 + OpenZeppelin + Hardhat (chai) in the chain repo. TypeScript, Fastify, drizzle-orm + Postgres (hand-written SQL migrations), ethers v6, jest + ts-jest in SettlX. React 19 + Vite + i18next in apps/web.

## Global Constraints

- The spec `docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md` governs. Its decisions D1-D24 are binding; a task never re-decides one.
- **SettlX repo** `D:\Sermium\SettlX-rc`, branch `b2b-escrow-carveout`. Never switch branches. Never push.
- **Chain repo** `D:\Sermium\private blockchain`. Task 1 creates and switches to branch `b2b-escrow-carveout` from `reserve-custody`, once; the chain tasks commit there. Never push. Its tests: `npx hardhat test` (one file: `npx hardhat test test/<file>`). After any change to `src/eip712.ts`, rebuild `@securex/core`: `cd packages/core && npx tsc -b .`.
- Commit messages: plain sentences saying what now holds, in each repo's style (`git log --oneline -10`). **No `Co-Authored-By`, no Claude or AI attribution of any kind**, no conventional-commit prefixes.
- **Stage exact paths only** (`git add <path> <path>`; `git rm <path>` for deletions; `git mv` for renames). Never `git add -A` or `git add .`, never with a subagent running. Never stage `contracts/escrow/test_snapshots/*`, `.superpowers/`, or the untracked `docs/*.pdf` / `docs/*.pptx` files.
- **deal-engine:** tests `cd services/deal-engine && npx jest <path>`; whole suite `npx jest`. Jest (ts-jest, isolated) does not type-check every test path that matters: also run `npx tsc --noEmit -p .` in `services/deal-engine` before every commit.
- **securex service:** `cd services/securex && npx tsc -b` after any change (deal-engine consumes its `dist`); its unit tests `npx jest src` (the `test/` integration file needs the linked `@securex/core`; run it as `npx jest test/escrow.int.test.ts -t "EIP-712"`).
- **apps/web:** `cd apps/web && npx tsc -b` (NOT `tsc -p .`, which checks nothing); build `SETTLX_BASE=app npm run build` (Git Bash) or `$env:SETTLX_BASE='app'; npm run build` (PowerShell).
- Money is integer base units (`bigint`) in every new computation, never `Number` or floats. Ledger rows are display strings made with `ethers.formatUnits`. A purchase milestone's `tranche_amount` is converted with `displayToBase(String(x), decimals)` (securex/actions.ts), the same conversion `markMilestoneReleased` uses for DUE rows.
- **Migrations:** hand-written SQL in `services/deal-engine/drizzle/NNNN_name.sql`, header comment, statements separated by `--> statement-breakpoint`. A manual entry goes in `drizzle/meta/_journal.json` with `idx` = number, `version: "7"`, `when` = previous `when` + 86400000, `breakpoints: true`. Edit `src/db/schema.ts` by hand in the same commit. Never run `drizzle-kit generate`. This plan's one migration is `0042_b2b_carveout.sql` (after 0041, `when` 1793955600000).
- **Line endings:** keep each file's own. Never `sed -i` on Windows (it strips CR). Edit with the Edit tool, or with node writing the file's own EOL. Non-ASCII text is written as UTF-8 only.
- **Locales** `apps/web/src/locales/{en,fr,zh,uk,ru}.json` are CRLF and hand-formatted: edit in place with the Edit tool, never re-serialise. Every user-visible string exists in all five.
- **Every machine-readable refusal** `code: 'X'` in `server.ts` or a file in `LITERAL_CODE_SOURCES` (`src/error-code-coverage.test.ts`, which includes `src/b2b/refusals.ts` and `src/b2b/routes.ts`) must appear in the web source (`apps/web/src/mode-refusal.ts` `B2B_CODES` for this feature).
- Tests make no network calls: chain, hot wallet, rails and database are faked.
- Comments explain why, not what. When a change makes a comment untrue, fix the comment in the same task.
- Devnet data is disposable: no backfill, no migration of old-escrow deals.
- Never read `.env` files, key files or the custody/deployer key files, and never print secrets.
- **Privacy rule** (spec §1, D3, D16, D19): the end buyer never learns the supplier's price or the margin: not from an event, the sale's audit trail, a route, or a payload they can fetch.

## File Structure

**Chain repo (`D:\Sermium\private blockchain`)**
- Modify `contracts/DealEscrow.sol`: the rider (storage, `APPROVE_RIDER_TYPEHASH`, `MAX_RIDER_ENTRIES`, `setRider`, `riderOf`, `carveOut`, release/refund/purge/rotation changes, events).
- Modify `src/eip712.ts` (`APPROVE_RIDER_TYPES`), `packages/core/src/index.ts` (export it).
- Create `test/DealEscrow.rider.test.ts` (every rule) and `test/DealEscrow.rider.property.test.ts` (seeded model check).
- Modify `test/DealEscrow.nonces.test.ts` (ten domains), `scripts/upgrade-escrow.ts` (probe).

**services/securex**
- Modify `src/typed-data.ts` (`APPROVE_RIDER_TYPES`, `riderTableHash`, `riderPayload`, `ESCROW_OP.ApproveRider`, drift check), `src/abi.ts`, `src/provider.ts` (`GAS_PURGE`, `gasForRider`), `src/escrow.ts` (`setRider`, `riderOf`, `carveOut`, `riderDigest`, purge gas), `src/index.ts`, `test/escrow.int.test.ts`.
- Create `src/rider.test.ts`.

**services/deal-engine**
- Create:
  - `src/b2b/carve-out.ts` (+test): rider table, carve-out ref, verdict;
  - `src/b2b/rider.ts` (+test): the rider plan for funding;
  - `src/b2b/supplier-pay.ts` (+test): paying DUE rows;
  - `src/b2b/supplier-pay-live.ts`: live wiring of supplier-pay and unrecorded;
  - `src/b2b/unrecorded.ts` (+test): the release-unrecorded alarm, re-derived;
  - `drizzle/0042_b2b_carveout.sql`.
- Modify:
  - `src/securex/nonces.ts`, `src/securex/actions.ts` (+test), `src/securex/approvals.ts` (+test), `src/securex/settlement.ts` (+test), `src/securex/runtime.ts`;
  - `src/b2b/refusals.ts`, `src/b2b/writers.ts` (+test), `src/b2b/view.ts` (+test), `src/b2b/lifecycle.ts`, `src/b2b/routes.ts` (+test), `src/b2b/eraser.ts` (+test);
  - `src/milestone-released.ts` (+test), `src/deal.repository.ts`, `src/db/schema.ts`, `drizzle/meta/_journal.json`;
  - `src/accounts/sweep.ts` (+test), `src/accounts/hot-wallet-check.ts` (+test);
  - `src/rails/public-payouts.ts` (+test), `src/rails/runtime.ts`, `src/rails/eraser.ts` (+test);
  - `src/fiat/payouts.ts` (+test), `src/fiat/runtime.ts`, `src/modes-guards.ts`, `src/server.ts`;
  - `src/e2e-b2b.ts`, `src/e2e-loans.ts`.
  - Rename `src/deal.repository.split.test.ts` to `src/deal.repository.b2b.test.ts`.
- Delete: `src/b2b/sale-split.ts`, `src/b2b/account-split.ts` (+test), `src/b2b/released.ts` (+test), `src/b2b/live.ts` (+test), `src/b2b/split.ts` (+test), `src/b2b/fake-port.fixture.ts`.

**apps/web**
- Modify `src/securex-sign.ts` (`signRider`), `src/api.ts` (sign payload type), `src/DealDetail.tsx` (accept sends `riderSignature`), `src/mode-refusal.ts` (`B2B_RIDER_SIGNATURE_REQUIRED`), `src/components/B2bSalePanel.tsx` (comment), `src/locales/{en,fr,zh,uk,ru}.json`.

**docs:** `Technical Architecture.md`, `Escrow-Transactions-Reference.md`, `domain-model.md`, `deal-state-machine.md`, `api-specification.md`, `How-SettlX-Is-Secured.md` + `.docx`, `Mainnet-Readiness.md`.

## Task list

1. Chain: `DealEscrow` rider, its typed data and its rule tests
2. Chain: the conservation property test, gas bounds, the upgrade probe
3. securex service: the rider calls and typed data
4. Engine: the trader signs the carve-out at acceptance
5. Engine: the rider is set before funding (`ensureRider`)
6. Engine: the supplier is paid from the carve-out when the release is recorded
7. Engine: the collection-time split is removed; the sale is collected like any other
8. Engine: release-unrecorded alarm on nonces; erasure without the trader address; refusal reasons
9. Web: the trader signs the carve-out
10. E2E: `e2e-b2b.ts` and `e2e-loans.ts`
11. Deploy on the devnet and run both e2e scripts
12. Docs

---

### Task 1: Chain: `DealEscrow` rider, its typed data and its rule tests

**Files:**
- Modify: `D:/Sermium/private blockchain/contracts/DealEscrow.sol`
- Modify: `D:/Sermium/private blockchain/src/eip712.ts`
- Modify: `D:/Sermium/private blockchain/packages/core/src/index.ts`
- Create: `D:/Sermium/private blockchain/test/DealEscrow.rider.test.ts`
- Modify: `D:/Sermium/private blockchain/test/DealEscrow.nonces.test.ts`

**Interfaces:**
- Produces (Solidity):
  - `APPROVE_RIDER_TYPEHASH`, `MAX_RIDER_ENTRIES`;
  - `setRider(bytes32 dealId, address payee, uint256[] nonces, uint256[] amounts, uint256 nonce, bytes sig)`;
  - `riderOf(bytes32) returns (address payee, uint256 outstanding, uint256[] nonces, uint256[] amounts)`;
  - `carveOut(bytes32, uint256) returns (uint256)`;
  - events `RiderSet(bytes32 indexed dealId)`, `CarveOutPaid(bytes32 indexed dealId, uint256 nonce)`.
- Produces (TS, `src/eip712.ts` and `@securex/core`): `APPROVE_RIDER_TYPES = { ApproveRider: [dealId bytes32, payee address, tableHash bytes32, nonce uint256] }`.
- Produces (test helper, exported from the rider test): `tableHash(nonces: bigint[], amounts: bigint[]): string` = `keccak256(abi.encode(uint256[], uint256[]))`.

- [ ] **Step 1: Branch the chain repo**

```bash
cd "/d/Sermium/private blockchain" && git status --short && git switch -c b2b-escrow-carveout reserve-custody
```
Expected: a clean status (or only untracked files that are not yours), then `Switched to a new branch 'b2b-escrow-carveout'`.

- [ ] **Step 2: Add the typed data**

In `src/eip712.ts`, after `TOP_UP_BUFFER_TYPES`, add:

```ts
/**
 * The seller's approval of a deal's rider (DealEscrow.setRider): `payee` is paid
 * `amounts[i]` out of the seller's release under nonce `nonces[i]`. `tableHash`
 * is keccak256(abi.encode(uint256[] nonces, uint256[] amounts)), a single
 * bytes32 for the reason ROTATE_TYPES binds `commitmentsHash` rather than an
 * array: one 32-byte value hashes the same way on both sides. Matches
 * APPROVE_RIDER_TYPEHASH in DealEscrow.sol.
 */
export const APPROVE_RIDER_TYPES = { ApproveRider: [
  { name: "dealId", type: "bytes32" }, { name: "payee", type: "address" },
  { name: "tableHash", type: "bytes32" }, { name: "nonce", type: "uint256" },
]};
```

In `packages/core/src/index.ts`, add `APPROVE_RIDER_TYPES` to the `../../../src/eip712` export list (after `TOP_UP_BUFFER_TYPES`).

- [ ] **Step 3: Write the failing rule tests**

Create `test/DealEscrow.rider.test.ts`:

```ts
/**
 * The rider: a deal's seller lets the escrow pay part of each of their
 * releases to a payee (SettlX's collection address, for a back-to-back
 * supplier), committed before any money moves and enforced at every release.
 *
 * Each rule has a test that tries to break it: a release that would dip into
 * a reserved carve-out, a carve-out paid twice, a carve-out paid to the buyer,
 * a rotation onto the payee, a purge that leaves an amount behind.
 *
 * TOTAL is 4_400_000. Two milestones, 60/40: tranches T1 = 2_640_000 and
 * T2 = 1_760_000 under release nonces 101 and 102; the supplier's carve-outs
 * C1 = 2_000_000 and C2 = 1_500_000.
 */
import { expect } from "chai";
import { ethers } from "hardhat";
import { deployFixture, domain, ACTIVATE_TYPES, TOTAL, ROTATION_DELAY } from "./DealEscrow.create.test";
import {
  RELEASE_TYPES, REFUND_TYPES, DISPUTE_TYPES, DESTROY_TYPES, ROTATE_TYPES, APPROVE_RIDER_TYPES,
} from "../src/eip712";

const coder = ethers.AbiCoder.defaultAbiCoder();
export const tableHash = (nonces: bigint[], amounts: bigint[]) =>
  ethers.keccak256(coder.encode(["uint256[]", "uint256[]"], [nonces, amounts]));

const BUFFER = (TOTAL * 1000n) / 10_000n;
const T1 = 2_640_000n, T2 = 1_760_000n, C1 = 2_000_000n, C2 = 1_500_000n;
const N1 = 101n, N2 = 102n, RIDER_NONCE = 1n;
const commitments: [string, string, string] = [ethers.id("c0"), ethers.id("c1"), ethers.id("c2")];

describe("DealEscrow — the rider (supplier carve-out)", () => {
  const dealId = ethers.id("rider-deal");
  const content = ethers.hexlify(ethers.randomBytes(64));

  let f: Awaited<ReturnType<typeof deployFixture>>;
  let d: Awaited<ReturnType<typeof domain>>;
  let escrowAddr: string;
  let payee: string;
  let deadline: number;

  beforeEach(async () => {
    f = await deployFixture();
    d = await domain(f.escrow);
    escrowAddr = await f.escrow.getAddress();
    payee = (await ethers.getSigners())[5].address;
    deadline = (await ethers.provider.getBlock("latest"))!.timestamp + 86_400;
    await f.escrow.connect(f.platform).create(
      dealId, f.buyer.address, f.seller.address, f.platform.address,
      await f.token.getAddress(), TOTAL, BUFFER, 0n, deadline,
      ethers.keccak256(content), commitments, content,
    );
  });

  const approve = async (signer = f.seller, nonces = [N1, N2], amounts = [C1, C2], to = payee, nonce = RIDER_NONCE) =>
    signer.signTypedData(d, APPROVE_RIDER_TYPES, { dealId, payee: to, tableHash: tableHash(nonces, amounts), nonce });
  const setRider = async (nonces = [N1, N2], amounts = [C1, C2], to = payee, sig?: string, nonce = RIDER_NONCE) =>
    f.escrow.connect(f.platform).setRider(dealId, to, nonces, amounts, nonce, sig ?? await approve(f.seller, nonces, amounts, to, nonce));
  const fund = async () => {
    await f.token.connect(f.buyer).approve(escrowAddr, TOTAL + BUFFER);
    return f.escrow.fund(dealId);
  };
  const activate = async () => {
    const m = { dealId, nonce: 1n };
    return f.escrow.activate(dealId, 1n, [
      await f.buyer.signTypedData(d, ACTIVATE_TYPES, m), await f.seller.signTypedData(d, ACTIVATE_TYPES, m),
    ]);
  };
  const live = async () => { await setRider(); await fund(); await activate(); };
  const release = async (to: string, amount: bigint, nonce: bigint, signers = [f.platform, f.seller]) => {
    const m = { dealId, to, amount, nonce };
    return f.escrow.release(dealId, to, amount, nonce, await Promise.all(signers.map((s) => s.signTypedData(d, RELEASE_TYPES, m))));
  };
  const bal = async (a: string) => (await f.token.balanceOf(a)) as bigint;

  describe("setting it", () => {
    it("records the payee and the table on the seller's signature, in Created, and says only the deal id", async () => {
      const tx = await setRider();
      await expect(tx).to.emit(f.escrow, "RiderSet").withArgs(dealId);
      const r = await f.escrow.riderOf(dealId);
      expect(r.payee).to.equal(payee);
      expect(r.outstanding).to.equal(C1 + C2);
      expect([...r.nonces]).to.deep.equal([N1, N2]);
      expect([...r.amounts]).to.deep.equal([C1, C2]);
      expect(await f.escrow.carveOut(dealId, N1)).to.equal(C1);
      expect(await f.escrow.nonceUsed(dealId, await f.escrow.APPROVE_RIDER_TYPEHASH(), RIDER_NONCE)).to.equal(true);
      expect(await f.escrow.nonceUsed(dealId, await f.escrow.RELEASE_TYPEHASH(), RIDER_NONCE)).to.equal(false);
    });

    it("may still be set once the deal is Funded, never once it is Active", async () => {
      await fund();
      await setRider();
      const other = ethers.id("rider-deal-2");
      const c2 = ethers.hexlify(ethers.randomBytes(8));
      const [, , , , , , b2, s2] = await ethers.getSigners();
      await f.token.mint(b2.address, TOTAL * 2n);
      await f.escrow.connect(f.platform).create(other, b2.address, s2.address, f.platform.address,
        await f.token.getAddress(), TOTAL, BUFFER, 0n, deadline, ethers.keccak256(c2), commitments, c2);
      await f.token.connect(b2).approve(escrowAddr, TOTAL + BUFFER);
      await f.escrow.fund(other);
      const m = { dealId: other, nonce: 1n };
      await f.escrow.activate(other, 1n, [await b2.signTypedData(d, ACTIVATE_TYPES, m), await s2.signTypedData(d, ACTIVATE_TYPES, m)]);
      const sig = await s2.signTypedData(d, APPROVE_RIDER_TYPES, { dealId: other, payee, tableHash: tableHash([N1], [C1]), nonce: 1n });
      await expect(f.escrow.connect(f.platform).setRider(other, payee, [N1], [C1], 1n, sig)).to.be.revertedWith("bad state");
    });

    it("is the registrar's to send, and only once", async () => {
      const sig = await approve();
      await expect(f.escrow.connect(f.outsider).setRider(dealId, payee, [N1, N2], [C1, C2], RIDER_NONCE, sig)).to.be.reverted;
      await setRider();
      await expect(setRider([N1], [C1], payee, undefined, 2n)).to.be.revertedWith("rider set");
    });

    it("needs the seller's own signature over exactly this payee and table", async () => {
      await expect(setRider([N1, N2], [C1, C2], payee, await approve(f.buyer))).to.be.revertedWith("seller must authorise");
      await expect(setRider([N1, N2], [C1, C2], payee, await approve(f.platform))).to.be.revertedWith("seller must authorise");
      await expect(setRider([N1, N2], [C1, C2 + 1n], payee, await approve(f.seller, [N1, N2], [C1, C2]))).to.be.revertedWith("seller must authorise");
      await expect(setRider([N1, N2], [C1, C2], f.outsider.address, await approve(f.seller))).to.be.revertedWith("seller must authorise");
    });

    it("refuses a payee that is nobody, the buyer or the seller", async () => {
      for (const p of [ethers.ZeroAddress, f.buyer.address, f.seller.address]) {
        await expect(setRider([N1, N2], [C1, C2], p)).to.be.revertedWith("bad payee");
      }
    });

    it("refuses a table that is uneven, empty, too long, has a zero or a repeated entry, or exceeds the total", async () => {
      await expect(setRider([N1, N2], [C1])).to.be.revertedWith("length mismatch");
      await expect(setRider([], [])).to.be.revertedWith("bad table size");
      const many = Array.from({ length: 100 }, (_, i) => BigInt(101 + i));
      await expect(setRider(many, many.map(() => 1n))).to.be.revertedWith("bad table size");
      await expect(setRider([N1, N2], [C1, 0n])).to.be.revertedWith("zero carve-out");
      await expect(setRider([N1, N1], [C1, 1n])).to.be.revertedWith("duplicate nonce");
      await expect(setRider([N1, N2], [TOTAL, 1n])).to.be.revertedWith("exceeds total");
    });
  });

  describe("a release with a carve-out", () => {
    it("pays the carve-out to the payee and the rest to the seller, in one transaction", async () => {
      await live();
      const tx = await release(f.seller.address, T1, N1);
      await expect(tx).to.emit(f.escrow, "CarveOutPaid").withArgs(dealId, N1);
      await expect(tx).to.emit(f.escrow, "Released").withArgs(dealId);
      expect(await bal(payee)).to.equal(C1);
      expect(await bal(f.seller.address)).to.equal(T1 - C1);
      expect((await f.escrow.riderOf(dealId)).outstanding).to.equal(C2);
      expect((await f.escrow.getDeal(dealId)).released).to.equal(T1);
    });

    it("pays the seller nothing, and sends no empty transfer, when the carve-out is the whole tranche", async () => {
      await setRider([N1, N2], [T1, C2]);
      await fund(); await activate();
      const tx = await release(f.seller.address, T1, N1);
      const receipt = await tx.wait();
      const token = (await f.token.getAddress()).toLowerCase();
      const transfers = receipt!.logs.filter((l) => l.address.toLowerCase() === token && l.topics[0] === ethers.id("Transfer(address,address,uint256)"));
      expect(await bal(f.seller.address)).to.equal(0n);
      expect(await bal(payee)).to.equal(T1);
      expect(transfers).to.have.length(1);
    });

    it("never pays a carve-out to the buyer, nor releases less than it", async () => {
      await live();
      await expect(release(f.buyer.address, T1, N1)).to.be.revertedWith("carve-out pays the seller");
      await expect(release(f.seller.address, C1 - 1n, N1)).to.be.revertedWith("below carve-out");
    });

    it("cannot take a release so large that the other milestone's carve-out is no longer covered", async () => {
      await live();
      // What is left after this release must still cover C2.
      await expect(release(f.seller.address, TOTAL - C2 + 1n, N1)).to.be.revertedWith("exceeds total");
      await release(f.seller.address, TOTAL - C2, N1);
      expect(await bal(payee)).to.equal(C1);
    });

    it("pays a carve-out once: its nonce cannot be replayed", async () => {
      await live();
      await release(f.seller.address, T1, N1);
      await expect(release(f.seller.address, T1, N1)).to.be.revertedWith("nonce used");
      expect(await bal(payee)).to.equal(C1);
    });

    it("settles out of order once every carve-out is paid, and returns the buffer", async () => {
      await live();
      await release(f.seller.address, T2, N2);
      const tx = await release(f.seller.address, T1, N1);
      await expect(tx).to.emit(f.escrow, "Settled").withArgs(dealId);
      expect(await bal(payee)).to.equal(C1 + C2);
      expect(await bal(f.seller.address)).to.equal(TOTAL - C1 - C2);
      expect((await f.escrow.getDeal(dealId)).state).to.equal(5n); // Settled
      expect(await bal(escrowAddr)).to.equal(0n);
    });

    it("lets a made-up nonce release only what no carve-out reserves, to the seller or to the buyer", async () => {
      await live();
      const free = TOTAL - C1 - C2;
      await expect(release(f.seller.address, free + 1n, 555n)).to.be.revertedWith("exceeds total");
      await expect(release(f.buyer.address, free + 1n, 556n, [f.platform, f.buyer])).to.be.revertedWith("exceeds total");
      await release(f.buyer.address, free, 557n, [f.platform, f.buyer]);
      await expect(release(f.seller.address, 1n, 558n)).to.be.revertedWith("exceeds total");
      // The carve-outs are still whole: each is released at exactly its amount, and the deal settles.
      await release(f.seller.address, C1, N1);
      await release(f.seller.address, C2, N2);
      expect(await bal(payee)).to.equal(C1 + C2);
      expect((await f.escrow.getDeal(dealId)).state).to.equal(5n);
    });

    it("leaves a deal with no rider releasing exactly as before", async () => {
      await fund(); await activate();
      const tx = await release(f.seller.address, TOTAL, 2n);
      await expect(tx).not.to.emit(f.escrow, "CarveOutPaid");
      expect(await bal(f.seller.address)).to.equal(TOTAL);
    });
  });

  describe("refund, dispute, deadline", () => {
    it("refunds what is not released to the buyer, the unpaid carve-out with it, and reserves nothing after", async () => {
      await live();
      await release(f.seller.address, T1, N1);
      const before = await bal(f.buyer.address);
      const m = { dealId, nonce: 900n };
      await f.escrow.refund(dealId, 900n, [await f.platform.signTypedData(d, REFUND_TYPES, m), await f.buyer.signTypedData(d, REFUND_TYPES, m)]);
      expect(await bal(f.buyer.address)).to.equal(before + (TOTAL - T1) + BUFFER);
      expect((await f.escrow.riderOf(dealId)).outstanding).to.equal(0n);
      expect(await bal(payee)).to.equal(C1);
    });

    it("pays the carve-out the same way while the deal is disputed", async () => {
      await live();
      await f.escrow.dispute(dealId, 800n, await f.buyer.signTypedData(d, DISPUTE_TYPES, { dealId, nonce: 800n }));
      await release(f.seller.address, T1, N1);
      expect(await bal(payee)).to.equal(C1);
    });

    it("pays the carve-out after the deadline too, on the buyer's and the seller's signatures alone", async () => {
      await live();
      await ethers.provider.send("evm_increaseTime", [86_401]);
      await ethers.provider.send("evm_mine", []);
      await expect(release(f.seller.address, T1, N1)).to.be.revertedWith("not a party");
      await release(f.seller.address, T1, N1, [f.buyer, f.seller]);
      expect(await bal(payee)).to.equal(C1);
    });
  });

  describe("rotation and purge", () => {
    const fresh = ethers.keccak256(coder.encode(["bytes32[3]"], [[ethers.id("n0"), ethers.id("n1"), ethers.id("n2")]]));
    const newCommitments: [string, string, string] = [ethers.id("n0"), ethers.id("n1"), ethers.id("n2")];
    const rotateSeller = async (to: string, nonce = 1n) => {
      const m = { dealId, oldParty: f.seller.address, newParty: to, commitmentsHash: fresh, nonce };
      return f.escrow.requestRotation(dealId, f.seller.address, to, fresh, nonce, [
        await f.seller.signTypedData(d, ROTATE_TYPES, m), await f.buyer.signTypedData(d, ROTATE_TYPES, m),
      ]);
    };
    const wait = async () => { await ethers.provider.send("evm_increaseTime", [Number(ROTATION_DELAY) + 1]); await ethers.provider.send("evm_mine", []); };

    it("still pays the payee after the seller is rotated, and the rest to the new seller", async () => {
      await live();
      const next = ethers.Wallet.createRandom();
      await rotateSeller(next.address);
      await wait();
      await f.escrow.executeRotation(dealId, newCommitments);
      const m = { dealId, to: next.address, amount: T1, nonce: N1 };
      await f.escrow.release(dealId, next.address, T1, N1, [
        await f.platform.signTypedData(d, RELEASE_TYPES, m), await next.signTypedData(d, RELEASE_TYPES, m),
      ]);
      expect(await bal(payee)).to.equal(C1);
      expect(await bal(next.address)).to.equal(T1 - C1);
    });

    it("never rotates a party onto the payee, asked before or after the rider was set", async () => {
      await setRider();
      await expect(rotateSeller(payee)).to.be.revertedWith("aliases a party");
      // A rotation onto the payee requested before the rider exists cannot be executed once it does.
      const other = ethers.id("rider-deal-3");
      const c3 = ethers.hexlify(ethers.randomBytes(8));
      const [, , , , , , b3, s3] = await ethers.getSigners();
      await f.escrow.connect(f.platform).create(other, b3.address, s3.address, f.platform.address,
        await f.token.getAddress(), TOTAL, BUFFER, 0n, deadline, ethers.keccak256(c3), commitments, c3);
      const rm = { dealId: other, oldParty: s3.address, newParty: payee, commitmentsHash: fresh, nonce: 1n };
      await f.escrow.requestRotation(other, s3.address, payee, fresh, 1n, [
        await s3.signTypedData(d, ROTATE_TYPES, rm), await b3.signTypedData(d, ROTATE_TYPES, rm),
      ]);
      const rsig = await s3.signTypedData(d, APPROVE_RIDER_TYPES, { dealId: other, payee, tableHash: tableHash([N1], [C1]), nonce: 1n });
      await f.escrow.connect(f.platform).setRider(other, payee, [N1], [C1], 1n, rsig);
      await wait();
      await expect(f.escrow.executeRotation(other, newCommitments)).to.be.revertedWith("aliases a party");
    });

    it("erases the rider with the rest of the record on purge", async () => {
      await live();
      await release(f.seller.address, T1, N1);
      await release(f.seller.address, T2, N2);
      for (const [who, n] of [[f.buyer, 701n], [f.platform, 703n]] as const) {
        await f.escrow.attestShareDestroyed(dealId, n, await who.signTypedData(d, DESTROY_TYPES, { dealId, nonce: n }));
      }
      await f.escrow.purge(dealId);
      const r = await f.escrow.riderOf(dealId);
      expect(r.payee).to.equal(ethers.ZeroAddress);
      expect(r.outstanding).to.equal(0n);
      expect([...r.nonces]).to.deep.equal([]);
      expect([...r.amounts]).to.deep.equal([]);
      expect(await f.escrow.carveOut(dealId, N1)).to.equal(0n);
    });
  });

  describe("privacy and gas", () => {
    it("writes neither the payee nor any carve-out amount into the escrow's log", async () => {
      await live();
      await release(f.seller.address, T1, N1);
      const logs = await ethers.provider.getLogs({ address: escrowAddr, fromBlock: 0, toBlock: "latest" });
      const bytes = logs.map((l) => (l.topics.join("") + l.data).toLowerCase()).join("");
      expect(bytes).not.to.include(payee.slice(2).toLowerCase());
      for (const a of [C1, C2, T1 - C1]) expect(bytes).not.to.include(a.toString(16).padStart(64, "0"));
    });

    it("releases with a carve-out, settles and returns the buffer under 200,000 gas", async () => {
      await live();
      await release(f.seller.address, T1, N1);
      const receipt = await (await release(f.seller.address, T2, N2)).wait();
      expect(receipt!.gasUsed).to.be.lessThan(200_000n);
    });

    it("sets a 99-entry rider within the gas the engine sends it with (200,000 + 60,000 per entry)", async () => {
      const nonces = Array.from({ length: 99 }, (_, i) => BigInt(101 + i));
      const amounts = nonces.map(() => 1n);
      const receipt = await (await setRider(nonces, amounts)).wait();
      expect(receipt!.gasUsed).to.be.lessThan(200_000n + 60_000n * 99n);
    });
  });
});
```

Note: the `transfers` filter in the "whole tranche" test reads Transfer logs of the token only; if `f.token.target` is not the log address form, compare with `await f.token.getAddress()` instead.

- [ ] **Step 4: Run them to see them fail**

Run: `cd "/d/Sermium/private blockchain" && npx hardhat test test/DealEscrow.rider.test.ts`
Expected: FAIL, compilation or `setRider is not a function` / `APPROVE_RIDER_TYPES` undefined.

- [ ] **Step 5: Implement the rider in `contracts/DealEscrow.sol`**

1. In the typehash block, change "The nine are distinct" to "The ten are distinct" and add after `CANCEL_ROTATION_TYPEHASH`:

```solidity
    /// The seller's approval of the deal's rider (`setRider`): its payee and its table, as one hash.
    bytes32 public constant APPROVE_RIDER_TYPEHASH =
        keccak256("ApproveRider(bytes32 dealId,address payee,bytes32 tableHash,uint256 nonce)");

    /// A SettlX deal has at most 99 milestones (securex/nonces.ts MAX_MILESTONE_SEQ), one carve-out each at most.
    uint256 public constant MAX_RIDER_ENTRIES = 99;
```

2. After the `partyUsed` mapping, add the storage, with its comment:

```solidity
    /**
     * A deal's RIDER: part of the seller's own releases, paid to someone else.
     *
     * A back-to-back trader sells to an end buyer what they buy from a
     * supplier. Without a rider each released tranche lands whole on the
     * trader's address, the supplier's share with it, and for that moment
     * the supplier's money is under the trader's key, not the escrow's. The
     * rider moves the split into the release: under release nonce `n` with a
     * committed carve-out `c`, the escrow pays `c` to `payee` and the rest to
     * the seller, in one transaction.
     *
     * The seller alone approves it (`ApproveRider`): it divides only the
     * seller's own proceeds. The buyer's money moves by exactly the same
     * releases and refunds as before, and the buyer neither signs nor sees
     * the table -- in a back-to-back sale it is the supplier's price.
     *
     * `outstanding` is what the unpaid carve-outs add up to. Every release
     * keeps `total - released >= outstanding`, so no release -- under a
     * made-up nonce, to the seller or to the buyer -- can reach money a
     * carve-out reserves, and the deal cannot settle while one is unpaid.
     * A refund returns everything not released to the buyer, carve-outs
     * included, and reserves nothing after.
     *
     * Keyed by deal id, not by address: a rotated seller still has the
     * carve-out taken from their releases. `_riderNonces` exists so `purge`
     * can find every amount to erase.
     */
    struct Rider {
        address payee;
        uint256 outstanding;
    }
    mapping(bytes32 => Rider) private _riders;
    mapping(bytes32 => uint256[]) private _riderNonces;
    mapping(bytes32 => mapping(uint256 => uint256)) private _carveOuts;
```

3. After `event Purged(...)`, add:

```solidity
    /// A rider was set. Like the rest: the deal id, no payee, no amount.
    event RiderSet(bytes32 indexed dealId);
    /// A release paid its carve-out to the rider's payee. The nonce says which release, as its calldata already does.
    event CarveOutPaid(bytes32 indexed dealId, uint256 nonce);
```

4. Add the views after `shareCommitments`:

```solidity
    function riderOf(bytes32 dealId) external view returns (
        address payee, uint256 outstanding, uint256[] memory nonces, uint256[] memory amounts
    ) {
        Rider storage r = _riders[dealId];
        nonces = _riderNonces[dealId];
        amounts = new uint256[](nonces.length);
        for (uint256 i = 0; i < nonces.length; i++) amounts[i] = _carveOuts[dealId][nonces[i]];
        return (r.payee, r.outstanding, nonces, amounts);
    }

    /// The carve-out committed under a release nonce; it stays readable once paid, until `purge`.
    function carveOut(bytes32 dealId, uint256 nonce) external view returns (uint256) {
        return _carveOuts[dealId][nonce];
    }
```

5. Add `setRider` after `activate`:

```solidity
    /**
     * Commit the deal's rider (see `_riders`), once, before any release.
     *
     * Created or Funded: `fund` is open to anyone holding the buyer's
     * allowance, so a rider confined to Created could be pre-empted by a
     * funding; what matters is that it exists before the first release, and
     * releases need Active. The registrar sends it, on the seller's signature
     * over this payee and this exact table.
     */
    function setRider(
        bytes32 dealId, address payee, uint256[] calldata nonces, uint256[] calldata amounts,
        uint256 nonce, bytes calldata sig
    ) external onlyRole(REGISTRAR_ROLE) {
        Deal storage d = _deals[dealId];
        require(d.state == State.Created || d.state == State.Funded, "bad state");
        require(_riders[dealId].payee == address(0), "rider set");
        // The payee is never a party: a rider paying the seller is no split, and one paying the buyer would let the
        // seller's approval move money to the buyer outside a refund.
        require(payee != address(0) && payee != d.buyer && payee != d.seller, "bad payee");
        require(nonces.length == amounts.length, "length mismatch");
        require(nonces.length > 0 && nonces.length <= MAX_RIDER_ENTRIES, "bad table size");
        _consumeNonce(dealId, APPROVE_RIDER_TYPEHASH, nonce);
        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(
            APPROVE_RIDER_TYPEHASH, dealId, payee, keccak256(abi.encode(nonces, amounts)), nonce
        )));
        require(ECDSA.recover(digest, sig) == d.seller, "seller must authorise");

        uint256 sum = 0;
        for (uint256 i = 0; i < nonces.length; i++) {
            require(amounts[i] > 0, "zero carve-out");
            require(_carveOuts[dealId][nonces[i]] == 0, "duplicate nonce");
            _carveOuts[dealId][nonces[i]] = amounts[i];
            sum += amounts[i];
        }
        require(sum <= d.total, "exceeds total");
        _riderNonces[dealId] = nonces;
        _riders[dealId] = Rider({payee: payee, outstanding: sum});
        emit RiderSet(dealId);
    }
```

6. Replace the body of `release` (keep its doc comment, and add a paragraph to it: "With a rider, a release under a nonce that carries a carve-out pays it to the rider's payee and the rest to the seller (see `_riders`); no release may leave less unreleased than the carve-outs still owed."):

```solidity
        Deal storage d = _deals[dealId];
        require(d.state == State.Active || d.state == State.Disputed, "bad state");
        require(to == d.buyer || to == d.seller, "destination not a party");
        require(amount > 0, "zero amount");
        // Spent before the arithmetic: a replayed carve-out nonce says "nonce used", it does not underflow below.
        _consumeNonce(dealId, RELEASE_TYPEHASH, nonce);

        Rider storage r = _riders[dealId];
        uint256 carve = _carveOuts[dealId][nonce];
        if (carve > 0) {
            require(to == d.seller, "carve-out pays the seller");
            require(amount >= carve, "below carve-out");
        }
        // What stays reserved after this release must still be unreleased after it.
        uint256 reservedAfter = r.outstanding - carve;
        require(d.released + amount + reservedAfter <= d.total, "exceeds total");

        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(RELEASE_TYPEHASH, dealId, to, amount, nonce))
        );
        _requireQuorum(d, digest, sigs, block.timestamp > d.deadline);

        // Every write before the first transfer.
        d.released += amount;
        r.outstanding = reservedAfter;
        bool settles = d.released == d.total;
        if (settles) d.state = State.Settled;

        if (carve > 0) IERC20(d.token).safeTransfer(r.payee, carve);
        if (amount > carve) IERC20(d.token).safeTransfer(to, amount - carve);
        if (carve > 0) emit CarveOutPaid(dealId, nonce);
        emit Released(dealId);

        if (settles) {
            emit Settled(dealId);
            // (keep the existing comment block about the buffer going home with the deal here)
            _returnBuffer(d, dealId);
        }
```

7. In `refund`, after `d.released = d.total;` add:

```solidity
        // The carve-outs not paid go back with the rest: nothing is reserved once the deal is refunded.
        _riders[dealId].outstanding = 0;
```

8. In `purge`, before `delete _pending[dealId];` add:

```solidity
        // The rider names the payee and the supplier's price: amounts like any other.
        uint256[] storage ns = _riderNonces[dealId];
        for (uint256 i = 0; i < ns.length; i++) delete _carveOuts[dealId][ns[i]];
        delete _riderNonces[dealId];
        delete _riders[dealId];
```

9. In `requestRotation`, extend the `"aliases a party"` require with `&& newParty != _riders[dealId].payee`, and add a sentence to its comment: the payee is refused as well, or the carve-out and the remainder would go to one address. In `executeRotation`, after the `partyUsed` re-check, add:

```solidity
        // The rider may have been set after the request: a seller rotated onto the payee would be paid both shares.
        require(newParty != _riders[dealId].payee, "aliases a party");
```

- [ ] **Step 6: Run the rider tests**

Run: `npx hardhat test test/DealEscrow.rider.test.ts`
Expected: PASS (all).

- [ ] **Step 7: Ten nonce domains**

In `test/DealEscrow.nonces.test.ts`:
1. Import `APPROVE_RIDER_TYPES` and `tableHash` (from `./DealEscrow.rider.test`).
2. Change "nine" to "ten" in the header comment and in the test names.
3. Add `[await f.escrow.APPROVE_RIDER_TYPEHASH(), APPROVE_RIDER_TYPES]` to the tag list, and change the size check to `10`.
4. Add a step that runs **first** in the "lets all nine operations" test (the deal is Funded in `beforeEach`, where `setRider` is allowed). Its table reserves 1 unit under nonce 999, so it does not touch the later release of 1n under N=1:

```ts
  const rider = async (n: bigint) => {
    const payee = ethers.getAddress(ethers.zeroPadValue("0xbeef03", 20));
    const sig = await f.seller.signTypedData(d, APPROVE_RIDER_TYPES, { dealId, payee, tableHash: tableHash([999n], [1n]), nonce: n });
    return f.escrow.connect(f.platform).setRider(dealId, payee, [999n], [1n], n, sig);
  };
```

Insert `[await f.escrow.APPROVE_RIDER_TYPEHASH(), rider]` as the first entry of `steps`.

Run: `npx hardhat test test/DealEscrow.nonces.test.ts`. Expected: PASS.

- [ ] **Step 8: The whole suite, and core**

Run: `npx hardhat test` then `cd packages/core && npx tsc -b .`
Expected: every test passes (the existing release, buffer, refund, privacy and rotate tests unchanged); core builds.

- [ ] **Step 9: Commit (chain repo)**

```bash
git add contracts/DealEscrow.sol src/eip712.ts packages/core/src/index.ts test/DealEscrow.rider.test.ts test/DealEscrow.nonces.test.ts
git commit -m "DealEscrow takes a per-deal rider the seller approves once, a payee and a carve-out per release nonce, and each release under such a nonce pays the carve-out to the payee and the rest to the seller in one transaction, never leaving less unreleased than the carve-outs still owed"
```

---

### Task 2: Chain: the conservation property test, gas bounds, the upgrade probe

**Files:**
- Create: `D:/Sermium/private blockchain/test/DealEscrow.rider.property.test.ts`
- Modify: `D:/Sermium/private blockchain/scripts/upgrade-escrow.ts`

**Interfaces:**
- Consumes: Task 1's contract surface and `tableHash` (exported from `test/DealEscrow.rider.test.ts`).

- [ ] **Step 1: Write the property test**

Create `test/DealEscrow.rider.property.test.ts`:

```ts
/**
 * The rider against a model, over seeded random runs: releases under the
 * carve-out nonces and made-up ones, to the seller and to the buyer, of
 * random amounts, replays, and a refund now and then. After every step the
 * escrow must agree with the model and keep three properties:
 *
 *   I1  total - released >= outstanding
 *   I2  each carve-out reaches the payee at most once, and only under its nonce
 *   I3  conservation: what left the escrow for the price is `released`, split
 *       exactly between the payee, the seller and the buyer
 *
 * The seed is fixed so a failure reproduces; RUNS x STEPS transactions.
 */
import { expect } from "chai";
import { ethers } from "hardhat";
import { deployFixture, domain, ACTIVATE_TYPES, TOTAL } from "./DealEscrow.create.test";
import { RELEASE_TYPES, REFUND_TYPES, APPROVE_RIDER_TYPES } from "../src/eip712";
import { tableHash } from "./DealEscrow.rider.test";

const RUNS = 12, STEPS = 10;
const BUFFER = 1_000n;
const commitments: [string, string, string] = [ethers.id("c0"), ethers.id("c1"), ethers.id("c2")];

function prng(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

describe("DealEscrow — the rider holds its invariants over random runs", () => {
  for (let run = 0; run < RUNS; run++) {
    it(`run ${run}`, async () => {
      const rnd = prng(0xc0ffee + run);
      const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
      const f = await deployFixture();
      const d = await domain(f.escrow);
      const escrowAddr = await f.escrow.getAddress();
      const payee = (await ethers.getSigners())[5].address;
      const dealId = ethers.id(`prop-${run}`);
      const content = ethers.hexlify(ethers.randomBytes(16));
      const deadline = (await ethers.provider.getBlock("latest"))!.timestamp + 86_400;
      await f.escrow.connect(f.platform).create(dealId, f.buyer.address, f.seller.address, f.platform.address,
        await f.token.getAddress(), TOTAL, BUFFER, 0n, deadline, ethers.keccak256(content), commitments, content);

      // Two or three carve-outs, summing to at most the total.
      const n = 2 + Math.floor(rnd() * 2);
      const nonces = Array.from({ length: n }, (_, i) => BigInt(101 + i));
      const amounts = nonces.map(() => 1n + BigInt(Math.floor(rnd() * Number(TOTAL / BigInt(n + 1)))));
      const sig = await f.seller.signTypedData(d, APPROVE_RIDER_TYPES, { dealId, payee, tableHash: tableHash(nonces, amounts), nonce: 1n });
      await f.escrow.connect(f.platform).setRider(dealId, payee, nonces, amounts, 1n, sig);
      await f.token.connect(f.buyer).approve(escrowAddr, TOTAL + BUFFER);
      await f.escrow.fund(dealId);
      const am = { dealId, nonce: 1n };
      await f.escrow.activate(dealId, 1n, [await f.buyer.signTypedData(d, ACTIVATE_TYPES, am), await f.seller.signTypedData(d, ACTIVATE_TYPES, am)]);

      const carve = new Map(nonces.map((x, i) => [x, amounts[i]]));
      const m = { released: 0n, outstanding: amounts.reduce((s, a) => s + a, 0n), payee: 0n, seller: 0n, buyerBack: 0n, used: new Set<bigint>(), open: true };
      const buyer0 = (await f.token.balanceOf(f.buyer.address)) as bigint;
      const pool = [...nonces, 201n, 202n, 203n];

      for (let s = 0; s < STEPS; s++) {
        if (m.open && rnd() < 0.08) {
          const rm = { dealId, nonce: 900n };
          await f.escrow.refund(dealId, 900n, [await f.platform.signTypedData(d, REFUND_TYPES, rm), await f.buyer.signTypedData(d, REFUND_TYPES, rm)]);
          m.buyerBack += TOTAL - m.released; m.released = TOTAL; m.outstanding = 0n; m.open = false;
        } else {
          const nonce = pick(pool);
          const toSeller = rnd() < 0.8;
          const c = carve.get(nonce) ?? 0n;
          const free = TOTAL - m.released - (m.outstanding - (m.used.has(nonce) ? 0n : c));
          const amount = pick([c > 0n ? c : 1n, free > 0n ? free : 1n, 1n + BigInt(Math.floor(rnd() * Number(TOTAL)))]);
          const to = toSeller ? f.seller.address : f.buyer.address;
          const signers = toSeller ? [f.platform, f.seller] : [f.platform, f.buyer];
          const ok = m.open && !m.used.has(nonce) && amount > 0n
            && !(c > 0n && (!toSeller || amount < c))
            && m.released + amount + (m.outstanding - c) <= TOTAL;
          const rm = { dealId, to, amount, nonce };
          const sent = f.escrow.release(dealId, to, amount, nonce, await Promise.all(signers.map((x) => x.signTypedData(d, RELEASE_TYPES, rm))));
          if (!ok) { await expect(sent).to.be.reverted; }
          else {
            await sent;
            m.used.add(nonce); m.released += amount; m.outstanding -= c; m.payee += c;
            if (toSeller) m.seller += amount - c; else m.buyerBack += amount;
            if (m.released === TOTAL) m.open = false;
          }
        }
        const deal = await f.escrow.getDeal(dealId);
        const r = await f.escrow.riderOf(dealId);
        expect(deal.released).to.equal(m.released);
        expect(r.outstanding).to.equal(m.outstanding);
        expect(TOTAL - deal.released >= r.outstanding).to.equal(true);                       // I1
        expect(await f.token.balanceOf(payee)).to.equal(m.payee);                            // I2
        expect(m.payee <= amounts.reduce((x, a) => x + a, 0n)).to.equal(true);
        expect(await f.token.balanceOf(f.seller.address)).to.equal(m.seller);                // I3
        // buyer0 was read after the funding pulled TOTAL + BUFFER; fee 0, so the whole buffer comes back at close.
        const buffer = m.open ? 0n : BUFFER;
        expect(await f.token.balanceOf(f.buyer.address)).to.equal(buyer0 + m.buyerBack + buffer);
        expect(await f.token.balanceOf(escrowAddr)).to.equal(TOTAL - m.released + (m.open ? BUFFER : 0n));
        expect(m.payee + m.seller + (m.buyerBack)).to.equal(m.released);
      }
    });
  }
});
```

- [ ] **Step 2: Run it**

Run: `npx hardhat test test/DealEscrow.rider.property.test.ts`
Expected: PASS, 12 runs. A failure prints the run number: rerun only that seed to investigate. Fix the contract, never the model, unless the model contradicts spec §4.

- [ ] **Step 3: Probe the new build in the upgrade script**

In `scripts/upgrade-escrow.ts`, after the `getDeal()` probe (the line logging "this build carries buffer and fee"), add:

```ts
  // The rider (back-to-back carve-outs) came after the guaranty fund: an escrow without `riderOf` would let SettlX
  // fund a back-to-back sale it cannot split, and the engine refuses that only at the first funding.
  await escrow.riderOf(ethers.ZeroHash);
  console.log("  riderOf() answers — this build carries the supplier carve-out");
```

`SHAPES` does not change: `getDeal`'s tuple is unchanged. Run `npx hardhat compile` (expected: no error) and `npx tsc --noEmit -p .` if the repo's tsconfig covers scripts (expected: clean).

- [ ] **Step 4: Commit (chain repo)**

```bash
git add test/DealEscrow.rider.property.test.ts scripts/upgrade-escrow.ts
git commit -m "The rider is checked against a model over seeded random runs of releases, replays and refunds, and the escrow upgrade proves the new build carries the carve-out before anything depends on it"
```

---

### Task 3: securex service: the rider calls and typed data

**Files:**
- Modify: `services/securex/src/typed-data.ts`, `src/abi.ts`, `src/provider.ts`, `src/escrow.ts`, `src/index.ts`
- Create: `services/securex/src/rider.test.ts`
- Modify: `services/securex/test/escrow.int.test.ts`

**Interfaces:**
- Consumes: `@securex/core` `APPROVE_RIDER_TYPES` (Task 1, after `cd "D:/Sermium/private blockchain/packages/core" && npx tsc -b .`).
- Produces:
  - `APPROVE_RIDER_TYPES: TypedTypes`;
  - `riderTableHash(nonces: bigint[], amounts: bigint[]): string`;
  - `riderPayload(chainId, escrow, dealId, payee, tableHash, nonce): TypedPayload`;
  - `ESCROW_OP.ApproveRider = '0xcadfd7defcb4b07385ab3897ad352769f16368c61ea156006c24fbcd45542481'`;
  - on `Securex`:
    - `setRider(dealId, payee, nonces, amounts, nonce, sig): Promise<{txHash}>`;
    - `riderOf(dealId): Promise<{ payee: string; outstanding: bigint; nonces: bigint[]; amounts: bigint[] }>`;
    - `carveOut(dealId, nonce): Promise<bigint>`;
    - `riderDigest(dealId, payee, tableHash, nonce): Promise<TypedPayload>`;
  - `GAS_PURGE`, `gasForRider(entries: number)`.

- [ ] **Step 1: Write the failing unit test**

Create `services/securex/src/rider.test.ts`:

```ts
import { ethers } from 'ethers';
import { APPROVE_RIDER_TYPES, ESCROW_OP, riderPayload, riderTableHash } from './typed-data';
import { gasForRider } from './provider';

describe('the rider typed data', () => {
  it("hashes the table as the contract's abi.encode(uint256[], uint256[])", () => {
    const want = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint256[]', 'uint256[]'], [[101n, 102n], [5n, 7n]]));
    expect(riderTableHash([101n, 102n], [5n, 7n])).toBe(want);
    expect(riderTableHash([102n, 101n], [7n, 5n])).not.toBe(want);
  });

  it('tags its nonce domain with the typehash of its type string', () => {
    const enc = ethers.TypedDataEncoder.from(APPROVE_RIDER_TYPES as any);
    expect(enc.encodeType('ApproveRider')).toBe('ApproveRider(bytes32 dealId,address payee,bytes32 tableHash,uint256 nonce)');
    expect(ESCROW_OP.ApproveRider).toBe(ethers.id(enc.encodeType('ApproveRider')));
  });

  it("builds the payload the seller signs and the escrow recovers", async () => {
    const w = ethers.Wallet.createRandom();
    const p = riderPayload(90210n, '0x' + 'ee'.repeat(20), ethers.id('d'), '0x' + 'aa'.repeat(20), riderTableHash([101n], [5n]), 1n);
    const sig = await w.signTypedData(p.domain, p.types as any, p.value);
    expect(ethers.verifyTypedData(p.domain, p.types as any, p.value, sig)).toBe(w.address);
  });

  it('sends a rider with gas for each entry', () => {
    expect(gasForRider(2).gasLimit).toBe(320_000);
  });
});
```

Run: `cd services/securex && npx jest src/rider.test.ts`. Expected: FAIL (exports missing).

- [ ] **Step 2: Implement**

`src/typed-data.ts`:
1. After `TOP_UP_BUFFER_TYPES`:

```ts
/** The seller approving a deal's rider (DealEscrow.setRider): a payee and the table of carve-outs, as one hash. */
export const APPROVE_RIDER_TYPES: TypedTypes = {
  ApproveRider: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'payee', type: 'address' },
    { name: 'tableHash', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
  ],
};

/** keccak256(abi.encode(uint256[] nonces, uint256[] amounts)): the table as DealEscrow.setRider hashes it. */
export function riderTableHash(nonces: bigint[], amounts: bigint[]): string {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint256[]', 'uint256[]'], [nonces, amounts]));
}
```

2. Add to `ESCROW_OP`: `ApproveRider: '0xcadfd7defcb4b07385ab3897ad352769f16368c61ea156006c24fbcd45542481',`.
3. After `topUpBufferPayload`:

```ts
export function riderPayload(
  chainId: bigint | number, escrow: string, dealId: string, payee: string, tableHash: string, nonce: bigint,
): TypedPayload {
  return { domain: escrowDomain(chainId, escrow), types: APPROVE_RIDER_TYPES, value: { dealId, payee, tableHash, nonce } };
}
```

4. In `assertMatchesCore`, add `APPROVE_RIDER_TYPES?: unknown` to the parameter type and, after the TopUpBuffer check:

```ts
  if (!same(core.APPROVE_RIDER_TYPES, APPROVE_RIDER_TYPES)) {
    throw new Error(`ApproveRider struct drifted from @securex/core: ${JSON.stringify(core.APPROVE_RIDER_TYPES)}`);
  }
```

`src/abi.ts`, in `ESCROW_ABI`, after the `topUpBuffer` line:

```ts
  'function setRider(bytes32 dealId, address payee, uint256[] nonces, uint256[] amounts, uint256 nonce, bytes sig)',
  'function riderOf(bytes32 dealId) view returns (address payee, uint256 outstanding, uint256[] nonces, uint256[] amounts)',
  'function carveOut(bytes32 dealId, uint256 nonce) view returns (uint256)',
```

And with the events (they carry the deal id, and the nonce for which release; never a payee or an amount):

```ts
  'event RiderSet(bytes32 indexed dealId)',
  'event CarveOutPaid(bytes32 indexed dealId, uint256 nonce)',
```

`src/provider.ts`, after `GAS_CALL`:

```ts
/** `purge` also erases a rider: up to 2 x 99 storage slots cleared (DealEscrow MAX_RIDER_ENTRIES). */
export const GAS_PURGE = { ...ZERO_GAS, gasLimit: 2_000_000 };
/** `setRider` writes two storage slots per entry (about 46k gas each); the contract test bounds it at this. */
export const gasForRider = (entries: number) => ({ ...ZERO_GAS, gasLimit: 200_000 + 60_000 * entries });
```

`src/escrow.ts`:
1. Import `GAS_PURGE, gasForRider` from `./provider` and `riderPayload` from `./typed-data`.
2. Add to the `Securex` interface, after `topUpBufferDigest`:

```ts
  /** Commit a deal's rider (registrar), on the seller's ApproveRider signature. */
  setRider(dealId: string, payee: string, nonces: bigint[], amounts: bigint[], nonce: bigint, sig: string): Promise<{ txHash: string }>;
  /** The deal's rider: payee zero when none was set. */
  riderOf(dealId: string): Promise<{ payee: string; outstanding: bigint; nonces: bigint[]; amounts: bigint[] }>;
  /** The carve-out committed under a release nonce (0 when none); still readable once paid, until the purge. */
  carveOut(dealId: string, nonce: bigint): Promise<bigint>;
  riderDigest(dealId: string, payee: string, tableHash: string, nonce: bigint): Promise<TypedPayload>;
```

3. Implement, after `topUpBufferDigest`:

```ts
    setRider: (dealId, payee, nonces, amounts, nonce, sig) =>
      send(() => escrow.setRider(dealId, payee, nonces, amounts, nonce, sig, gasForRider(nonces.length)) as Promise<ethers.ContractTransactionResponse>),

    riderOf: async (dealId) => {
      const r = await escrow.riderOf(dealId);
      return { payee: r[0] as string, outstanding: r[1] as bigint, nonces: [...r[2]].map((x) => BigInt(x)), amounts: [...r[3]].map((x) => BigInt(x)) };
    },

    carveOut: async (dealId, nonce) => (await escrow.carveOut(dealId, nonce)) as bigint,

    riderDigest: async (dealId, payee, tableHash, nonce) => riderPayload(await chainId(), cfg.escrow, dealId, payee, tableHash, nonce),
```

4. Change `purgeDeal` to send with `GAS_PURGE` instead of `GAS_CALL`.

`src/index.ts`: export `riderPayload`, `riderTableHash`, `APPROVE_RIDER_TYPES` beside the other payload builders, and `GAS_PURGE`, `gasForRider` beside `ZERO_GAS`.

`test/escrow.int.test.ts`: in the nonce-domain tag test, add `ApproveRider: [core.APPROVE_RIDER_TYPES, 'ApproveRider(bytes32 dealId,address payee,bytes32 tableHash,uint256 nonce)'],`.

- [ ] **Step 3: Run**

Run: `cd services/securex && npx jest src && npx jest test/escrow.int.test.ts -t "EIP-712" && npx tsc -b`
Expected: all pass (the drift check and the tag test pass with the rebuilt core), build clean.

- [ ] **Step 4: Commit (SettlX)**

```bash
git add services/securex/src/typed-data.ts services/securex/src/abi.ts services/securex/src/provider.ts services/securex/src/escrow.ts services/securex/src/index.ts services/securex/src/rider.test.ts services/securex/test/escrow.int.test.ts
git commit -m "The SecureX client sets and reads a deal's rider, builds the ApproveRider payload and its table hash as the escrow computes them, and purges with gas enough to erase a rider"
```

---

### Task 4: Engine: the trader signs the carve-out at acceptance

**Files:**
- Modify: `services/deal-engine/src/securex/nonces.ts`, `src/securex/actions.ts`, `src/securex/actions.test.ts`, `src/securex/approvals.ts`, `src/securex/approvals.test.ts`
- Create: `services/deal-engine/src/b2b/carve-out.ts`, `src/b2b/carve-out.test.ts`
- Modify: `services/deal-engine/src/b2b/refusals.ts`, `src/server.ts`
- Modify: `apps/web/src/mode-refusal.ts`, `apps/web/src/locales/{en,fr,zh,uk,ru}.json` (the new code's words, so `error-code-coverage.test.ts` stays green)

**Interfaces:**
- Consumes: `riderPayload`, `riderTableHash` from `@settlx/securex` (Task 3).
- Produces:
  - `NONCE.rider = 1n`;
  - `SecurexAction` adds `{ kind: 'rider' }`;
  - `export interface RiderTable { payee: string; nonces: bigint[]; amounts: bigint[] }` in `securex/actions.ts`;
  - `payloadFor(env, deal, {kind:'rider'}, { rider })`;
  - `checkApprovalSignature(..., extra: { chargeAmount?: bigint; rider?: RiderTable })`;
  - `b2b/carve-out.ts`:
    - `riderTable(lines: Array<{ seq: number; trancheAmount: string | number | null }>, decimals: number, payee: string): RiderTable`;
    - `sameRider(a: RiderTable, b: RiderTable): boolean`;
    - `carveOutRef(escrowDealId: string, seq: number): string`;
    - `interface CarveOutOnChain { payee: string; releaseNonceUsed: boolean; carveOut: bigint }`;
    - `carveOutVerdict(on: CarveOutOnChain, row: { amount: bigint }, collection: string): 'PAID' | 'NOT_RELEASED' | 'MISMATCH'`;
  - `RIDER_SIGNATURE_REQUIRED` refusal (409, `B2B_RIDER_SIGNATURE_REQUIRED`);
  - server helper `riderTableOf(deal): Promise<RiderTable | null>` (null: no live link; throws `NoCollectionAddressError` without a hot wallet).

- [ ] **Step 1: Write the failing tests**

Create `src/b2b/carve-out.test.ts`:

```ts
import { ethers } from 'ethers';
import { carveOutRef, carveOutVerdict, riderTable, sameRider } from './carve-out';

const PAYEE = '0x' + 'ab'.repeat(20);

describe("a back-to-back sale's rider table", () => {
  it('is the purchase amounts in base units, keyed by each milestone release nonce, in seq order', () => {
    const t = riderTable([{ seq: 2, trancheAmount: '350.00' }, { seq: 1, trancheAmount: '500.5' }], 6, PAYEE);
    expect(t).toEqual({ payee: ethers.getAddress(PAYEE), nonces: [101n, 102n], amounts: [500_500_000n, 350_000_000n] });
  });

  it('rounds a stored amount down to the token, as the DUE row will', () => {
    expect(riderTable([{ seq: 1, trancheAmount: '1.1234567' }], 6, PAYEE).amounts).toEqual([1_123_456n]);
  });

  it('refuses a milestone without an amount, no milestone at all, or no address', () => {
    expect(() => riderTable([{ seq: 1, trancheAmount: null }], 6, PAYEE)).toThrow(/milestone 1/);
    expect(() => riderTable([{ seq: 1, trancheAmount: '0' }], 6, PAYEE)).toThrow(/milestone 1/);
    expect(() => riderTable([], 6, PAYEE)).toThrow(/no milestones/);
    expect(() => riderTable([{ seq: 1, trancheAmount: '1' }], 6, ethers.ZeroAddress)).toThrow(/collection address/);
  });

  it('compares two tables entry by entry, the payee whatever its case', () => {
    const a = riderTable([{ seq: 1, trancheAmount: '1' }], 6, PAYEE);
    expect(sameRider(a, { ...a, payee: a.payee.toLowerCase() })).toBe(true);
    expect(sameRider(a, { ...a, amounts: [2n] })).toBe(false);
    expect(sameRider(a, { ...a, nonces: [102n] })).toBe(false);
  });
});

describe('a carve-out on chain', () => {
  const on = { payee: PAYEE, releaseNonceUsed: true, carveOut: 500n };
  it('is paid once its release nonce is spent and the escrow holds the same amount for the collection address', () => {
    expect(carveOutVerdict(on, { amount: 500n }, PAYEE.toUpperCase().replace('0X', '0x'))).toBe('PAID');
  });
  it('is not released while the nonce is unspent', () => {
    expect(carveOutVerdict({ ...on, releaseNonceUsed: false }, { amount: 500n }, PAYEE)).toBe('NOT_RELEASED');
  });
  it('is a mismatch when the amount or the payee differs', () => {
    expect(carveOutVerdict(on, { amount: 501n }, PAYEE)).toBe('MISMATCH');
    expect(carveOutVerdict({ ...on, payee: '0x' + 'cd'.repeat(20) }, { amount: 500n }, PAYEE)).toBe('MISMATCH');
  });
  it('is referenced by the escrow deal and the release nonce', () => {
    expect(carveOutRef('0xABCD', 2)).toBe('carveout:0xabcd:102');
  });
});
```

In `src/securex/actions.test.ts`, add:

```ts
describe('the rider step', () => {
  it("parses 'rider' and builds the ApproveRider payload over the table's hash, with the rider nonce", async () => {
    expect(parseAction('rider')).toEqual({ kind: 'rider' });
    const rider = { payee: '0x' + 'ab'.repeat(20), nonces: [101n], amounts: [5n] };
    const p = await payloadFor(env, deal, { kind: 'rider' }, { rider });
    expect(p.types).toEqual(APPROVE_RIDER_TYPES);
    expect(p.value).toEqual({ dealId: chainDealId(deal.id), payee: rider.payee, tableHash: riderTableHash([101n], [5n]), nonce: 1n });
  });
  it('refuses to build it without a table', async () => {
    await expect(payloadFor(env, deal, { kind: 'rider' })).rejects.toThrow(/table/);
  });
});
```

(Use the file's existing `env` and `deal` fixtures; import `APPROVE_RIDER_TYPES`, `riderTableHash` from `@settlx/securex`.)

In `src/securex/approvals.test.ts`, add:
- a SELLER's rider signature over the table is accepted and returned (`party: 'SELLER'`, `signature`);
- a BUYER approving `{kind:'rider'}` is refused with status 403;
- a signature over another table is `SIGNATURE_INVALID`.

Use the file's existing deps fake; build the signature with `payloadFor(env, {...deal, buyer, seller}, {kind:'rider'}, {rider})` and the seller wallet.

Run: `cd services/deal-engine && npx jest src/b2b/carve-out.test.ts src/securex/actions.test.ts src/securex/approvals.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement the pure parts**

`src/securex/nonces.ts`, in `NONCE`, after `activate`:

```ts
  // The seller's approval of a back-to-back sale's rider (DealEscrow.setRider): once per deal, its own domain.
  rider: 1n,
```

`src/securex/actions.ts`:
1. Import `riderPayload`, `riderTableHash` from `@settlx/securex`.
2. Add `| { kind: 'rider' }` to `SecurexAction`, and:

```ts
/** A back-to-back sale's carve-outs (DealEscrow rider): paid to `payee` out of the seller's release under each nonce. */
export interface RiderTable { payee: string; nonces: bigint[]; amounts: bigint[] }
```

3. `parseAction`: accept `'rider'` with `'activate' | 'permit' | 'refund'`.
4. `payloadFor`: `extra` gains `rider?: RiderTable`. Add the case:

```ts
    case 'rider': {
      if (!extra.rider) throw new Error("the supplier's carve-out cannot be signed without its table");
      return riderPayload(env.chainId, env.escrow, id, extra.rider.payee, riderTableHash(extra.rider.nonces, extra.rider.amounts), NONCE.rider);
    }
```

`src/securex/approvals.ts`:
1. `extra` becomes `{ chargeAmount?: bigint; rider?: RiderTable }`.
2. Pass `rider: extra.rider` to `payloadFor`.
3. Right after `if (approver === 'SETTLX') return { ok: true };`, add:

```ts
  // The rider divides the seller's own proceeds: the seller alone approves it, and the buyer never sees its table.
  if (action.kind === 'rider' && approver !== 'SELLER') {
    return { ok: false, status: 403, code: 'SIGNATURE_INVALID', error: "only the sale's seller approves its supplier's carve-out" };
  }
```

Create `src/b2b/carve-out.ts`:

```ts
import { ethers } from 'ethers';
import { displayToBase, type RiderTable } from '../securex/actions';
import { NONCE } from '../securex/nonces';

/**
 * The supplier's carve-out on a back-to-back sale (spec 2026-11-26 §5). The escrow pays it straight to SettlX's
 * collection address out of each release of the sale (DealEscrow rider); the engine pays the supplier from there.
 *
 * The table is the purchase's milestones, each converted as markMilestoneReleased converts it into a DUE row, so a
 * DUE row's amount is its carve-out exactly; keyed by the sale milestone's release nonce, in seq order.
 */
export type { RiderTable } from '../securex/actions';

export function riderTable(
  lines: Array<{ seq: number; trancheAmount: string | number | null }>, decimals: number, payee: string,
): RiderTable {
  if (!ethers.isAddress(payee) || BigInt(payee) === 0n) throw new Error('the collection address is not an address');
  if (!lines.length) throw new Error('the purchase has no milestones');
  const nonces: bigint[] = [];
  const amounts: bigint[] = [];
  for (const l of [...lines].sort((a, b) => a.seq - b.seq)) {
    const amount = l.trancheAmount == null ? 0n : displayToBase(String(l.trancheAmount), decimals);
    if (amount <= 0n) throw new Error(`purchase milestone ${l.seq} has no amount`);
    nonces.push(NONCE.release(l.seq));
    amounts.push(amount);
  }
  return { payee: ethers.getAddress(payee), nonces, amounts };
}

export function sameRider(a: RiderTable, b: RiderTable): boolean {
  return a.payee.toLowerCase() === b.payee.toLowerCase() && a.nonces.length === b.nonces.length
    && a.nonces.every((n, i) => n === b.nonces[i] && a.amounts[i] === b.amounts[i]);
}

/**
 * The reference a supplier payment is written under (a withdrawal's or wire order's collect_ref, the payout row's):
 * the escrow deal and the release nonce name one release exactly, and are known without reading a receipt.
 */
export function carveOutRef(escrowDealId: string, seq: number): string {
  return `carveout:${escrowDealId.toLowerCase()}:${NONCE.release(seq)}`;
}

export interface CarveOutOnChain { payee: string; releaseNonceUsed: boolean; carveOut: bigint }

/**
 * Whether the escrow paid a DUE row's carve-out to the collection address. Chain state is the proof: a release
 * nonce that carries a carve-out is spent only by a release that paid it to the rider's payee (DealEscrow.release).
 */
export function carveOutVerdict(on: CarveOutOnChain, row: { amount: bigint }, collection: string): 'PAID' | 'NOT_RELEASED' | 'MISMATCH' {
  if (!on.releaseNonceUsed) return 'NOT_RELEASED';
  if (on.payee.toLowerCase() !== collection.toLowerCase() || on.carveOut !== row.amount) return 'MISMATCH';
  return 'PAID';
}
```

`src/b2b/refusals.ts`, after `PAIR_LOCKED`:

```ts
/** A linked sale is accepted only with the trader's ApproveRider signature (DealEscrow.setRider, spec 2026-11-26 D20). */
export const RIDER_SIGNATURE_REQUIRED: B2bRefusal = {
  status: 409, code: 'B2B_RIDER_SIGNATURE_REQUIRED',
  error: "sign your supplier's share of each tranche with your key vault before accepting: the escrow pays it to SettlX for your supplier and the rest to you",
};
```

- [ ] **Step 3: Wire the server**

In `src/server.ts`:

1. `actionName`: `'rider'` falls through to `a.kind` already; no change needed (check it).
2. `gateSecurexApproval`:
   - `extra` becomes `{ chargeAmount?: bigint; rider?: RiderTable } = {}`;
   - pass `{ chargeAmount, rider: extra.rider }` to `checkApprovalSignature`;
   - store `meta: extra.rider ? { ...verdict.meta, tableHash: riderTableHash(extra.rider.nonces, extra.rider.amounts) } : ...` (the existing charge branch is kept).
3. Add, near `approvalDeal`:

```ts
class NoCollectionAddressError extends Error {
  constructor() { super('this deployment has no SecureX hot wallet to collect a back-to-back supplier\'s share'); }
}

/**
 * The supplier's carve-out of a linked sale (b2b/carve-out.ts): its purchase's amounts, paid to the hot wallet out of
 * each release. Null when the sale has no live link.
 */
async function riderTableOf(deal: any): Promise<RiderTable | null> {
  if (deal.b2bRole !== 'SALE') return null;
  const link = await repo.liveLinkOfSale(deal.id);
  if (!link || link.state === 'CANCELLED') return null;
  const hw = hotWallet();
  if (!hw) throw new NoCollectionAddressError();
  const { env } = await dealChain(deal);
  return riderTable(await repo.listMilestones(link.purchaseDealId), env.decimals, hw.address);
}
```

4. The sign route `GET /v1/deals/:id/securex/sign/:action`: right after the `inspectionBlocksRelease` line, add:

```ts
  // The supplier's carve-out: the trader's alone to see and sign (spec 2026-11-26 D19); the table comes with it so the
  // browser checks every figure before signing.
  if (action.kind === 'rider') {
    if (party !== 'SELLER') return reply.code(403).send({ error: "only the sale's seller signs its supplier's carve-out" });
    let rider: RiderTable | null;
    try { rider = await riderTableOf(deal); }
    catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    if (!rider) return reply.code(404).send({ error: 'this sale has no purchase linked to it' });
    const own = await dealKeyAddress(u.userId, id);
    if (!own) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
    const { env } = await dealChain(deal);
    const d = await approvalDeal(deal);
    const payload = await payloadFor(env, { ...d, buyer: null, seller: own }, action, { rider });
    const plain = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
    return reply.send(plain({ payload, address: own, party, rider: { ...rider, decimals: env.decimals } }));
  }
```

5. The accept route `POST /v1/deals/:id/accept`, right after the `gateSecurexApproval(..., 'SELLER', { kind: 'activate' }, body)` line:

```ts
  // A linked sale: the trader's approval of the supplier's carve-out, which the escrow is given before funding
  // (DealEscrow.setRider, securex/settlement.ts ensureRider). Checked and kept now, as the activate signature is.
  if (link && link.state === 'LINKED') {
    if (typeof body.riderSignature !== 'string' || !body.riderSignature) return sendRefusal(reply, RIDER_SIGNATURE_REQUIRED);
    let rider: RiderTable | null;
    try { rider = await riderTableOf(deal); }
    catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
    if (rider && !(await gateSecurexApproval(reply, deal, 'SELLER', { kind: 'rider' }, { signature: body.riderSignature }, { rider }))) return;
  }
```

6. Imports:
   - `riderTable`, `type RiderTable` from `./b2b/carve-out`;
   - `riderTableHash` from `@settlx/securex`;
   - `RIDER_SIGNATURE_REQUIRED` from `./b2b/refusals`;
   - `hotWallet` (already imported; check).

`apps/web/src/mode-refusal.ts`: add `'B2B_RIDER_SIGNATURE_REQUIRED'` to `B2B_CODES`.

Locales, `b2b.refusal`, after `B2B_PAIR_LOCKED`, edited in place (each file's own indentation and CRLF):
- en: `"B2B_RIDER_SIGNATURE_REQUIRED": "Sign your supplier's share with your key vault before accepting: at each release the escrow pays it straight to SettlX for your supplier, and the rest to you.",`
- fr: `"B2B_RIDER_SIGNATURE_REQUIRED": "Signez la part de votre fournisseur avec votre coffre de clés avant d'accepter : à chaque libération, l'entiercement la verse directement à SettlX pour votre fournisseur, et le reste à vous.",`
- zh: `"B2B_RIDER_SIGNATURE_REQUIRED": "接受前请用您的密钥库签署供应商份额：每次放款时，托管会将该份额直接支付给 SettlX 以转付您的供应商，其余部分归您。",`
- uk: `"B2B_RIDER_SIGNATURE_REQUIRED": "Перш ніж прийняти, підпишіть частку свого постачальника своїм сховищем ключів: під час кожного вивільнення ескроу сплачує її напряму SettlX для вашого постачальника, а решту вам.",`
- ru: `"B2B_RIDER_SIGNATURE_REQUIRED": "Прежде чем принять, подпишите долю своего поставщика своим хранилищем ключей: при каждом высвобождении эскроу выплачивает её напрямую SettlX для вашего поставщика, а остаток вам.",`

- [ ] **Step 4: Run**

Run: `cd services/deal-engine && npx jest src/b2b/carve-out.test.ts src/securex src/error-code-coverage.test.ts src/b2b/routes.test.ts && npx tsc --noEmit -p .`
Then: `cd ../../apps/web && npx tsc -b`.
Expected: all pass, both typechecks clean.

- [ ] **Step 5: Commit**

```bash
git add services/deal-engine/src/securex/nonces.ts services/deal-engine/src/securex/actions.ts services/deal-engine/src/securex/actions.test.ts services/deal-engine/src/securex/approvals.ts services/deal-engine/src/securex/approvals.test.ts services/deal-engine/src/b2b/carve-out.ts services/deal-engine/src/b2b/carve-out.test.ts services/deal-engine/src/b2b/refusals.ts services/deal-engine/src/server.ts apps/web/src/mode-refusal.ts apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/zh.json apps/web/src/locales/uk.json apps/web/src/locales/ru.json
git commit -m "A trader accepts a back-to-back sale only with their signature over the supplier's carve-out, the purchase amounts paid to SettlX's collection address out of each release, which only they can fetch and sign"
```

---

### Task 5: Engine: the rider is set before funding (`ensureRider`)

**Files:**
- Create: `services/deal-engine/src/b2b/rider.ts`, `src/b2b/rider.test.ts`
- Modify: `src/securex/settlement.ts`, `src/securex/settlement.test.ts`, `src/securex/runtime.ts`, `src/server.ts` (`fundingErrorReply`)

**Interfaces:**
- Consumes: Task 3 client (`setRider`, `riderOf`), Task 4 `riderTable`, `sameRider`, `RiderTable`, `payloadFor`.
- Produces:
  - `b2b/rider.ts`:
    - `interface RiderPlan extends RiderTable { signature: string }`;
    - `class RiderPlanError extends Error`;
    - `interface RiderPlanDeps`;
    - `riderPlanOf(d, deal: { id: string; b2bRole?: string | null }): Promise<RiderPlan | null>`;
  - `settlement.ts`:
    - `SettlementDeps.riderPlan?(deal): Promise<RiderPlan | null>`;
    - `SettlementDeps.riderSet?(deal, txHash): Promise<unknown>`;
    - `class RiderMismatchError extends Error`;
    - `SettlementDeal.b2bRole?: string | null`;
    - `sx` Pick adds `'setRider' | 'riderOf'`.

- [ ] **Step 1: Write the failing tests**

Create `src/b2b/rider.test.ts`:

```ts
import { ethers } from 'ethers';
import { payloadFor, type SecurexEnv } from '../securex/actions';
import { RiderPlanError, riderPlanOf, type RiderPlanDeps } from './rider';

const seller = ethers.Wallet.createRandom();
const HOT = '0x' + 'ab'.repeat(20);
const env: SecurexEnv = { chainId: 90210n, escrow: '0x' + 'ee'.repeat(20), decimals: 6, platform: '0x' + '11'.repeat(20), permitPayload: async () => { throw new Error('unused'); } };
const sale = { id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', b2bRole: 'SALE', totalAmount: '1000.00', feeBps: 300 };
const lines = [{ seq: 1, trancheAmount: '500.00' }, { seq: 2, trancheAmount: '350.00' }];

async function signed(amounts = lines) {
  const table = { payee: ethers.getAddress(HOT), nonces: [101n, 102n], amounts: amounts.map((l) => ethers.parseUnits(String(l.trancheAmount), 6)) };
  const p = await payloadFor(env, { id: sale.id, totalAmount: sale.totalAmount, feeBps: sale.feeBps, milestones: [], buyer: null, seller: seller.address }, { kind: 'rider' }, { rider: table });
  return seller.signTypedData(p.domain, p.types as any, p.value);
}

function deps(over: Partial<RiderPlanDeps> = {}): RiderPlanDeps {
  return {
    liveLink: async () => ({ state: 'LINKED', purchaseDealId: 'purchase' }),
    purchaseMilestones: async () => lines,
    collectionAddress: () => HOT,
    env: async () => env,
    signature: async () => signed(),
    sellerAddress: async () => seller.address,
    ...over,
  };
}

describe("the rider a linked sale is funded with", () => {
  it('is the purchase table, the hot wallet and the trader\'s stored signature, checked again now', async () => {
    const plan = await riderPlanOf(deps(), sale);
    expect(plan).toMatchObject({ payee: ethers.getAddress(HOT), nonces: [101n, 102n], amounts: [500_000_000n, 350_000_000n] });
    expect(plan!.signature).toMatch(/^0x/);
  });

  it('is none for a deal that is not a linked sale', async () => {
    expect(await riderPlanOf(deps(), { ...sale, b2bRole: null })).toBeNull();
    expect(await riderPlanOf(deps({ liveLink: async () => null }), sale)).toBeNull();
    expect(await riderPlanOf(deps({ liveLink: async () => ({ state: 'CANCELLED', purchaseDealId: 'p' }) }), sale)).toBeNull();
  });

  it('refuses without a hot wallet, without the trader\'s signature, or with one over other amounts', async () => {
    await expect(riderPlanOf(deps({ collectionAddress: () => null }), sale)).rejects.toThrow(RiderPlanError);
    await expect(riderPlanOf(deps({ signature: async () => null }), sale)).rejects.toThrow(/accept the sale again/);
    const other = await signed([{ seq: 1, trancheAmount: '499.00' }, { seq: 2, trancheAmount: '350.00' }]);
    await expect(riderPlanOf(deps({ signature: async () => other }), sale)).rejects.toThrow(/accept the sale again/);
  });
});
```

In `src/securex/settlement.test.ts`:
1. Extend the `harness` `sx` with:

```ts
    riderOf: async () => rider.on,
    setRider: async (...a: any[]) => { calls.push(['setRider', ...a]); rider.on = { payee: a[1], outstanding: 0n, nonces: a[2], amounts: a[3] }; return { txHash: '0xs' }; },
```

with a module-level `const rider = { on: { payee: ethers.ZeroAddress, outstanding: 0n, nonces: [] as bigint[], amounts: [] as bigint[] } };`, reset in a `beforeEach`.

2. Add:

```ts
describe('funding a back-to-back sale', () => {
  const plan = { payee: '0x' + 'ab'.repeat(20), nonces: [101n, 102n], amounts: [5n, 7n], signature: '0xsig' };
  const sale = { ...deal, escrowContractId: chainDealId(deal.id), b2bRole: 'SALE' };

  it('sets the rider before any money moves, once, and records it', async () => {
    const set: string[] = [];
    const { s, calls } = harness({ riderPlan: async () => plan, riderSet: async (_d, tx) => { set.push(tx); } });
    await expect(s.fund(sale)).rejects.toThrow(); // no funding permit stored here: it stops right after the rider
    const names = calls.map((c) => c[0]);
    expect(names[0]).toBe('setRider');
    expect(calls[0].slice(1)).toEqual([sale.escrowContractId, plan.payee, plan.nonces, plan.amounts, NONCE.rider, plan.signature]);
    expect(set).toEqual(['0xs']);
  });

  it('does not set it again when the escrow already holds the same rider', async () => {
    rider.on = { payee: plan.payee, outstanding: 12n, nonces: plan.nonces, amounts: plan.amounts };
    const { s, calls } = harness({ riderPlan: async () => plan });
    await expect(s.fund(sale)).rejects.toThrow();
    expect(calls.map((c) => c[0])).not.toContain('setRider');
  });

  it('funds nothing when the escrow holds another rider', async () => {
    rider.on = { payee: plan.payee, outstanding: 12n, nonces: plan.nonces, amounts: [5n, 8n] };
    const { s, calls } = harness({ riderPlan: async () => plan });
    await expect(s.fund(sale)).rejects.toBeInstanceOf(RiderMismatchError);
    expect(calls.map((c) => c[0])).toEqual([]);
  });

  it('funds an ordinary deal without asking the escrow for a rider', async () => {
    const { s, calls } = harness({ riderPlan: async () => null });
    await expect(s.fund({ ...deal, escrowContractId: chainDealId(deal.id) })).rejects.toThrow();
    expect(calls.map((c) => c[0])).not.toContain('setRider');
  });
});
```

If the file already has a full funding fixture (stored permit + activate signatures, as its existing `fund` tests build), use it instead, so `fund` completes: assert `setRider` comes before `permitAndFund` in `calls`.

Run: `npx jest src/b2b/rider.test.ts src/securex/settlement.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement**

Create `src/b2b/rider.ts`:

```ts
import { payloadFor, type RiderTable, type SecurexEnv } from '../securex/actions';
import { verifyPartySignature } from '../securex/seats';
import { riderTable } from './carve-out';

/**
 * The rider a linked sale is funded with (DealEscrow.setRider; securex/settlement.ts ensureRider): its purchase's
 * table, paid to the hot wallet, and the trader's ApproveRider signature given at acceptance. The signature is
 * checked again against the table as it stands now: a purchase or a hot wallet that changed since makes the trader
 * accept again, and nothing is funded meanwhile.
 */
export interface RiderPlan extends RiderTable { signature: string }

export class RiderPlanError extends Error {
  constructor(message: string) { super(message); this.name = 'RiderPlanError'; }
}

export interface RiderPlanDeps {
  liveLink(saleId: string): Promise<{ state: string; purchaseDealId: string } | null>;
  purchaseMilestones(purchaseId: string): Promise<Array<{ seq: number; trancheAmount: string | number | null }>>;
  /** The hot wallet's address, or null on a deployment without one. */
  collectionAddress(): string | null;
  env(): Promise<SecurexEnv>;
  /** The trader's stored 'rider' signature (securex_signatures, party SELLER), or null. */
  signature(saleId: string): Promise<string | null>;
  sellerAddress(sale: { id: string }): Promise<string | null>;
}

export async function riderPlanOf(
  d: RiderPlanDeps, deal: { id: string; b2bRole?: string | null; totalAmount?: string | number; feeBps?: number },
): Promise<RiderPlan | null> {
  if (deal.b2bRole !== 'SALE') return null;
  const link = await d.liveLink(deal.id);
  if (!link || link.state === 'CANCELLED') return null;
  const payee = d.collectionAddress();
  if (!payee) throw new RiderPlanError('this deployment has no hot wallet to collect the supplier\'s share: a back-to-back sale cannot be funded');
  const env = await d.env();
  const table = riderTable(await d.purchaseMilestones(link.purchaseDealId), env.decimals, payee);
  const signature = await d.signature(deal.id);
  if (!signature) throw new RiderPlanError("the trader has not approved the supplier's carve-out: they accept the sale again");
  const seller = await d.sellerAddress(deal);
  const payload = await payloadFor(env, {
    id: deal.id, totalAmount: deal.totalAmount ?? '0', feeBps: deal.feeBps ?? 0, milestones: [], buyer: null, seller,
  }, { kind: 'rider' }, { rider: table });
  if (!seller || !verifyPartySignature(payload, signature, seller)) {
    throw new RiderPlanError("the trader's approval does not match the purchase or the collection address as they stand: they accept the sale again");
  }
  return { ...table, signature };
}
```

In `src/securex/settlement.ts`:
1. Add `b2bRole?: string | null;` to `SettlementDeal`.
2. Add `'setRider' | 'riderOf'` to the `sx` Pick.
3. Add to `SettlementDeps`:

```ts
  /** A back-to-back sale's rider (b2b/rider.ts riderPlanOf); null for any other deal. Throws when it cannot be had. */
  riderPlan?: (deal: SettlementDeal) => Promise<RiderPlan | null>;
  /** The rider was just set on the escrow: its platform audit (best effort). */
  riderSet?: (deal: SettlementDeal, txHash: string) => Promise<unknown>;
```

4. Add after the other error classes:

```ts
/** The escrow holds a rider other than the one this sale is funded with: nothing is funded (spec 2026-11-26 D9). */
export class RiderMismatchError extends Error {
  constructor(message: string) { super(message); this.name = 'RiderMismatchError'; }
}
```

5. Add a private method to `SecurexSettlement`:

```ts
  /**
   * A linked sale's rider on the escrow before any money moves (DealEscrow.setRider allows Created and Funded). Set
   * when absent, then read back: a rider other than the plan stops the funding, so no back-to-back sale is ever
   * funded without its supplier's carve-out. Run on every funding attempt: a crash after the escrow was created is
   * repaired by the next finalisation.
   */
  private async ensureRider(deal: SettlementDeal): Promise<void> {
    const plan = await this.d.riderPlan?.(deal);
    if (!plan) return;
    const id = deal.escrowContractId!;
    let on = await this.d.sx.riderOf(id);
    if (BigInt(on.payee) === 0n) {
      const { txHash } = await this.d.sx.setRider(id, plan.payee, plan.nonces, plan.amounts, NONCE.rider, plan.signature);
      await Promise.resolve(this.d.riderSet?.(deal, txHash)).catch(() => undefined);
      on = await this.d.sx.riderOf(id);
    }
    if (!sameRider(on, plan)) {
      throw new RiderMismatchError("the escrow holds another carve-out than this sale's purchase: nothing was funded");
    }
  }
```

6. In `fund`, right after the `if (!deal.escrowContractId) throw ...` line (first, before the permit and signature checks: setting the rider moves no money, and the funding must never start without it), add `await this.ensureRider(deal);`.
7. Import `sameRider` from `../b2b/carve-out` and `type RiderPlan` from `../b2b/rider`.

In `src/securex/runtime.ts` `securexSettlement(...)` deps, add:

```ts
    riderPlan: (deal) => riderPlanOf({
      liveLink: (id) => repo.liveLinkOfSale(id),
      purchaseMilestones: (id) => repo.listMilestones(id) as any,
      collectionAddress: () => hotWallet()?.address ?? null,
      env: () => securexEnv(token ?? undefined),
      signature: async (id) => (await repo.partySignatures(id, 'rider')).SELLER?.signature ?? null,
      sellerAddress: async (d) => (d as any).sellerId ? dealKeyLookup(repo)((d as any).sellerId, d.id) : null,
    }, deal),
    // On the platform log: the sale's own history is its end buyer's to read.
    riderSet: (deal, txHash) => repo.recordAudit(null, 'system', 'B2B_RIDER_SET', { saleDealId: deal.id, txHash }),
```

Use whatever name this file already uses for the env reader of `token` (the same one `env:` uses above it).

In `src/server.ts` `fundingErrorReply(e, approver)`: map `RiderMismatchError` and `RiderPlanError` to `{ status: 409, body: { error: e.message } }`.

- [ ] **Step 3: Run**

Run: `npx jest src/b2b/rider.test.ts src/securex && npx tsc --noEmit -p .`
Expected: PASS, clean.

- [ ] **Step 4: Commit**

```bash
git add services/deal-engine/src/b2b/rider.ts services/deal-engine/src/b2b/rider.test.ts services/deal-engine/src/securex/settlement.ts services/deal-engine/src/securex/settlement.test.ts services/deal-engine/src/securex/runtime.ts services/deal-engine/src/server.ts
git commit -m "A back-to-back sale is funded only once the escrow holds its supplier's carve-out: the rider is set before any money moves, read back, and a rider other than the purchase's stops the funding"
```

---

### Task 6: Engine: the supplier is paid from the carve-out when the release is recorded

**Files:**
- Create: `services/deal-engine/src/b2b/supplier-pay.ts`, `src/b2b/supplier-pay.test.ts`, `src/b2b/supplier-pay-live.ts`
- Modify: `src/b2b/writers.ts`, `src/b2b/writers.test.ts`, `src/deal.repository.ts`, `src/deal.repository.split.test.ts`, `src/milestone-released.ts`, `src/milestone-released.test.ts`, `src/rails/runtime.ts`, `src/accounts/hot-wallet-check.ts` (+ its test), `src/server.ts`

**Interfaces:**
- Consumes: Task 4 `carveOutRef`, `carveOutVerdict`, `CarveOutOnChain`; Task 3 `riderOf`, `carveOut`, `nonceUsed`.
- Produces:
  - `b2b/supplier-pay.ts`:
    - `interface DueRow { id: string; seq: number; amount: bigint; releaseTx: string | null }`;
    - `interface SupplierPayContext { linkId; saleDealId; purchaseDealId; supplierId; channel: SupplierChannel; supplierWallet: string | null; supplierChain: string | null; supplierBankAccountId: string | null; currency: string | null; bankId: string | null; escrowDealId: string; due: DueRow[] }`;
    - `interface SupplierPayDeps`;
    - `paySupplierRow(d, saleDealId, seq): Promise<'PAID' | 'NOT_DUE' | 'NOT_RELEASED' | 'MISMATCH'>`;
    - `payDueSuppliers(d): Promise<{ paid: number }>`;
  - `b2b/writers.ts`:
    - `supplierWriter(ctx: SupplierPayContext, env: SupplierEnv, sink?): (tx: LedgerTx, row: DueRow) => Promise<string>`;
    - `supplierRedemption(ctx, row, collectRef, redemption): Promise<Redemption | null>`;
    - `SupplierEnv { decimals; hotWallet; nowMs; redemption: Redemption | null; wireProblem; collectRef }`;
  - repository:
    - `supplierPayContext(saleDealId)`;
    - `paySupplierRow(saleDealId, row: {id, seq}, collectRef, write: (tx) => Promise<string>): Promise<boolean>`;
    - `salesWithDueSupplierRows(): Promise<string[]>`;
    - `b2bSupplierDueInHotWallet(): Promise<bigint>`;
  - `MilestoneReleasedDeps.paySupplier?(dealId, seq): Promise<unknown>`;
  - `liveSupplierPayDeps(repo, log, decimals, redemption): SupplierPayDeps | null`.

- [ ] **Step 1: Write the failing tests**

Create `src/b2b/supplier-pay.test.ts`:

```ts
import { payDueSuppliers, paySupplierRow, type DueRow, type SupplierPayContext, type SupplierPayDeps } from './supplier-pay';
import type { TxSink } from './writers';

const HOT = '0x' + 'ab'.repeat(20);
const ESCROW_DEAL = '0x' + '12'.repeat(32);

function world(channel: 'ACCOUNT' | 'WALLET' | 'WIRE', rows: DueRow[], onChain: Record<number, { used: boolean; carve: bigint }>) {
  const due = new Map(rows.map((r) => [r.id, { ...r }]));
  const paid: Array<{ id: string; ref: string; collectRef: string }> = [];
  const credits: any[] = [];
  const withdrawals: any[] = [];
  const orders: any[] = [];
  const alarms: Array<[string, number]> = [];
  const audits: any[] = [];
  const sink: TxSink = {
    credit: async (_tx, e) => { credits.push(e); return true; },
    hasEntry: async () => false,
    insertWithdrawal: async (_tx, row) => { if (withdrawals.some((w) => w.collectRef === row.collectRef)) return null; withdrawals.push(row); return `w${withdrawals.length}`; },
    withdrawalRecorded: async () => false,
    insertWireOrder: async (_tx, row) => { if (orders.some((o) => o.collectRef === row.collectRef)) return null; orders.push(row); return `o${orders.length}`; },
    wireOrderRecorded: async () => false,
  };
  const ctx = (): SupplierPayContext => ({
    linkId: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', supplierId: 'supplier', channel,
    supplierWallet: channel === 'WALLET' ? '0x52908400098527886E0F7030069857D2E4169EE7' : null,
    supplierChain: channel === 'WALLET' ? 'ethereum-sepolia' : null,
    supplierBankAccountId: channel === 'WIRE' ? 'ba1' : null, currency: channel === 'WIRE' ? 'EUR' : null, bankId: channel === 'WIRE' ? 'DELUBAC' : null,
    escrowDealId: ESCROW_DEAL, due: [...due.values()].sort((a, b) => a.seq - b.seq),
  });
  const d: SupplierPayDeps = {
    context: async () => (due.size ? ctx() : null),
    carveOut: async (_e, seq) => ({ payee: HOT, releaseNonceUsed: onChain[seq]?.used ?? false, carveOut: onChain[seq]?.carve ?? 0n }),
    collectionAddress: HOT, decimals: 6,
    redemption: async (_n, _dst, _g, ref) => ({ redemptionRef: `ref:${ref}`, payoutNonce: null }),
    wireProblem: async () => null,
    pay: async (_sale, row, collectRef, write) => {
      if (!due.has(row.id)) return false;
      const ref = await write({} as any);
      due.delete(row.id);
      paid.push({ id: row.id, ref, collectRef });
      return true;
    },
    salesWithDue: async () => (due.size ? ['sale'] : []),
    mismatchAlarm: async (sale, seq) => { alarms.push([sale, seq]); },
    paidAudit: async (c, row, ref) => { audits.push([c.saleDealId, row.seq, ref]); },
    log: () => {},
    now: () => 1_700_000_000_000,
    sink,
  };
  return { d, paid, credits, withdrawals, orders, alarms, audits };
}

const row = (id: string, seq: number, amount: bigint): DueRow => ({ id, seq, amount, releaseTx: `0xrel${seq}` });

describe("paying a supplier from the escrow's carve-out", () => {
  it('credits a secure supplier once the release paid the carve-out to the hot wallet', async () => {
    const w = world('ACCOUNT', [row('p1', 1, 500n)], { 1: { used: true, carve: 500n } });
    expect(await paySupplierRow(w.d, 'sale', 1)).toBe('PAID');
    expect(w.credits).toEqual([expect.objectContaining({ userId: 'supplier', kind: 'B2B_SUPPLIER', ref: 'b2b:p1', dealId: 'purchase', tx: '0xrel1', amount: '0.0005' })]);
    expect(w.paid).toEqual([{ id: 'p1', ref: 'b2b:p1', collectRef: `carveout:${ESCROW_DEAL}:101` }]);
    expect(w.audits).toEqual([['sale', 1, 'b2b:p1']]);
  });

  it('queues a public supplier\'s wallet payout and a fiat supplier\'s wire, under the carve-out reference', async () => {
    const wal = world('WALLET', [row('p1', 1, 500n)], { 1: { used: true, carve: 500n } });
    await paySupplierRow(wal.d, 'sale', 1);
    expect(wal.withdrawals).toEqual([expect.objectContaining({
      dealId: 'purchase', party: 'SUPPLIER', purpose: 'B2B_SUPPLIER', gross: '500', holder: HOT,
      collectRef: `carveout:${ESCROW_DEAL}:101`, redemptionRef: `ref:carveout:${ESCROW_DEAL}:101`, milestoneSeq: 1,
    })]);
    const wire = world('WIRE', [row('p1', 1, 5_000_000n)], { 1: { used: true, carve: 5_000_000n } });
    await paySupplierRow(wire.d, 'sale', 1);
    expect(wire.orders).toEqual([expect.objectContaining({
      dealId: 'purchase', party: 'SUPPLIER', bankAccountId: 'ba1', currency: 'EUR', collectRef: `carveout:${ESCROW_DEAL}:101`, collectTx: '0xrel1', status: 'QUEUED',
    })]);
  });

  it('waits while the release nonce is unspent, and alarms once on a carve-out that differs from the row', async () => {
    const w = world('ACCOUNT', [row('p1', 1, 500n), row('p2', 2, 300n)], { 1: { used: false, carve: 500n }, 2: { used: true, carve: 301n } });
    expect(await paySupplierRow(w.d, 'sale', 1)).toBe('NOT_RELEASED');
    expect(await paySupplierRow(w.d, 'sale', 2)).toBe('MISMATCH');
    expect(await paySupplierRow(w.d, 'sale', 2)).toBe('MISMATCH');
    expect(w.paid).toEqual([]);
    expect(w.alarms).toEqual([['sale', 2]]);
  });

  it('pays each carve-out exactly once, whatever the order and however many passes run', async () => {
    const amounts = [500n, 300n, 200n];
    const w = world('ACCOUNT', amounts.map((a, i) => row(`p${i + 1}`, i + 1, a)), { 1: { used: true, carve: 500n }, 2: { used: true, carve: 300n }, 3: { used: true, carve: 200n } });
    for (const seq of [3, 1, 3, 2, 1]) await paySupplierRow(w.d, 'sale', seq);
    await payDueSuppliers(w.d);
    await payDueSuppliers(w.d);
    expect(w.paid.map((p) => p.id).sort()).toEqual(['p1', 'p2', 'p3']);
    expect(w.credits.reduce((s, c) => s + BigInt(Math.round(Number(c.amount) * 1e6)), 0n)).toBe(1000n);
  });

  it('pays in a pass every DUE row the chain shows released, and leaves the others', async () => {
    const w = world('ACCOUNT', [row('p1', 1, 500n), row('p2', 2, 300n)], { 1: { used: true, carve: 500n }, 2: { used: false, carve: 300n } });
    expect(await payDueSuppliers(w.d)).toEqual({ paid: 1 });
    expect(w.paid.map((p) => p.id)).toEqual(['p1']);
  });
});
```

In `src/deal.repository.split.test.ts` (renamed in Task 7), add with the file's mocked-transaction harness. Add `notInArray` to the `drizzle-orm` mock if the method uses it.

```ts
describe("paying a supplier's DUE row from a carve-out", () => {
  const write = async () => 'b2b:p1';

  it('writes by channel, marks the row PAID with its reference and the purchase milestone PAID, on the locked link and row', async () => {
    queue.push([LINK], [{ id: 'p1', seq: 1, status: 'DUE', amount: '500' }], [{ state: 'ACTIVE' }]);
    expect(await repo.paySupplierRow('sale', { id: 'p1', seq: 1 }, 'carveout:0xd:101', write)).toBe(true);
    expect(reads.slice(0, 2).map((r) => r.lock)).toEqual(['update', 'update']);
    const payout = writes.find((x) => x.table === 'b2bSupplierPayouts')!;
    expect(payout.set).toMatchObject({ status: 'PAID', ref: 'b2b:p1', collectRef: 'carveout:0xd:101' });
    const ms = writes.find((x) => x.table === 'milestones')!;
    expect(ms.set).toMatchObject({ state: 'PAID' });
    expect(eqs(ms.where)).toMatchObject({ 'milestones.dealId': 'purchase', 'milestones.seq': 1, 'milestones.state': 'RELEASED' });
  });

  it('writes nothing for a row no longer DUE, or a sale without a live link', async () => {
    queue.push([LINK], []);
    expect(await repo.paySupplierRow('sale', { id: 'p1', seq: 1 }, 'r', write)).toBe(false);
    queue.push([]);
    expect(await repo.paySupplierRow('sale', { id: 'p1', seq: 1 }, 'r', write)).toBe(false);
    expect(writes).toEqual([]);
  });
});

describe('carve-outs in the hot wallet not yet paid to a supplier', () => {
  it('are the DUE rows of non-fiat sales, in base units', async () => {
    executed.push([{ due: '850' }]);
    expect(await repo.b2bSupplierDueInHotWallet()).toBe(850n);
  });
});
```

In `src/milestone-released.test.ts`, add:
- `paySupplier` is called with `(dealId, seq)` after `markMilestoneReleased`;
- its failure is warned and does not stop the settlement or the escrow close.

Follow the file's existing deps fake.

In `src/accounts/hot-wallet-check.test.ts`: rename `b2bHeld` to `b2bSupplierDue` in every case, keeping the arithmetic.

Run: `npx jest src/b2b/supplier-pay.test.ts src/deal.repository.split.test.ts src/milestone-released.test.ts src/accounts/hot-wallet-check.test.ts`. Expected: FAIL.

- [ ] **Step 2: Adapt the supplier writer**

In `src/b2b/writers.ts`:
1. Replace `SupplierEnv`, `supplierRedemptions` and `supplierWriter` with:

```ts
export interface SupplierEnv {
  decimals: number;
  hotWallet: string;
  nowMs: number;
  /** WALLET: the payout's redemption, computed before the transaction (it may read the rail). */
  redemption: Redemption | null;
  /** WIRE: why the supplier's stamped account cannot be paid now, or null (fiat/payouts.ts accountProblem). */
  wireProblem: AccountProblem | null;
  /** The carve-out's reference (b2b/carve-out.ts carveOutRef): the withdrawal's or wire order's unique collect_ref. */
  collectRef: string;
}

/** WALLET: the redemption of a DUE row's payout, deterministic in its collect reference, read before the transaction. */
export async function supplierRedemption(ctx: SupplierPayContext, row: DueRow, collectRef: string, redemption: RedemptionOf): Promise<Redemption | null> {
  if (ctx.channel !== 'WALLET' || !ctx.supplierChain || !ctx.supplierWallet) return null;
  return redemption(ctx.supplierChain, ctx.supplierWallet, row.amount, collectRef);
}

/**
 * The supplier's money for one DUE row, by their channel, out of the carve-out the escrow paid into the hot wallet
 * (spec 2026-11-26 §5.3); answers the ref the payout row keeps.
 */
export function supplierWriter(ctx: SupplierPayContext, env: SupplierEnv, sink: TxSink = DB_SINK): (tx: LedgerTx, row: DueRow) => Promise<string> {
  return async (tx, row) => {
    if (!row.releaseTx) throw new Error(`supplier payout ${row.id}: its sale milestone has no release transaction recorded`);
    if (ctx.channel === 'ACCOUNT') {
      const ref = `b2b:${row.id}`;
      await sink.credit(tx, {
        userId: ctx.supplierId, kind: 'B2B_SUPPLIER', amount: ethers.formatUnits(row.amount, env.decimals), ref, dealId: ctx.purchaseDealId, tx: row.releaseTx,
      });
      return ref;
    }
    if (ctx.channel === 'WALLET') {
      if (!env.redemption || !ctx.supplierWallet || !ctx.supplierChain) throw new Error(`no redemption for supplier payout ${row.id} yet: retried next pass`);
      const id = await sink.insertWithdrawal(tx, publicRow({
        dealId: ctx.purchaseDealId, userId: ctx.supplierId, party: 'SUPPLIER', hotWallet: env.hotWallet, network: ctx.supplierChain,
        destination: ctx.supplierWallet, gross: row.amount, red: env.redemption, nowMs: env.nowMs, purpose: 'B2B_SUPPLIER',
        milestoneSeq: row.seq, collectRef: env.collectRef,
      }));
      if (!id) throw new Error(`supplier payout ${row.id}: its collect reference is already used`);
      return id;
    }
    if (!ctx.supplierBankAccountId || !ctx.bankId || !ctx.currency) throw new Error(`supplier payout ${row.id}: the purchase has no stamped account, bank or currency`);
    const id = await sink.insertWireOrder(tx, wireRow({
      dealId: ctx.purchaseDealId, bankId: ctx.bankId, currency: ctx.currency, party: 'SUPPLIER', userId: ctx.supplierId,
      bankAccountId: ctx.supplierBankAccountId, gross: row.amount, decimals: env.decimals, problem: env.wireProblem,
      milestoneSeq: row.seq, collectRef: env.collectRef, collectTx: row.releaseTx,
    }));
    if (!id) throw new Error(`supplier payout ${row.id}: its collect reference is already used`);
    return id;
  };
}
```

2. Import `type DueRow, type SupplierPayContext` from `./supplier-pay` instead of `./split`. Keep `accountTraderWriter`, `publicTraderWriter` and `wireTraderWriter` until Task 7 deletes them. They still take the old `CollectedTransfer` from `./split`; leave that import for them.
3. Update the file's header comment: the supplier is paid out of the carve-out, the trader by the ordinary passes.

In `src/b2b/writers.test.ts`, change the supplier cases to the new signature: `supplierWriter(ctx, { decimals: 6, hotWallet, nowMs, redemption, wireProblem, collectRef: 'carveout:0xd:101' }, sink)(tx, row)`. Assert the same rows, with `collectRef` = the carve-out ref and `collectTx`/`tx` = `row.releaseTx`.

- [ ] **Step 3: Implement the pay module**

Create `src/b2b/supplier-pay.ts`:

```ts
import type { LedgerTx } from '../accounts/ledger';
import type { AccountProblem } from '../fiat/payouts';
import { carveOutRef, carveOutVerdict, type CarveOutOnChain } from './carve-out';
import type { SupplierChannel } from './lifecycle';
import { supplierRedemption, supplierWriter, type RedemptionOf, type TxSink } from './writers';

/**
 * Paying a back-to-back supplier (spec 2026-11-26 §5.3).
 *
 * The escrow paid the supplier's carve-out into SettlX's collection address (the hot wallet) in the release itself
 * (DealEscrow rider); the release's bookkeeping made the supplier's row DUE (repo.markMilestoneReleased). This pays
 * that row by the supplier's channel, from the hot wallet, as soon as the chain shows the carve-out paid: right after
 * the release is recorded (milestone-released.ts) and again on every rails pass for whatever is still DUE.
 *
 * One transaction per row, on the locked row (repo.paySupplierRow): a row is paid once, whichever caller gets there
 * first. A carve-out on chain that differs from the row is never paid: it is alarmed once, for an operator.
 */
export interface DueRow { id: string; seq: number; amount: bigint; releaseTx: string | null }

export interface SupplierPayContext {
  linkId: string; saleDealId: string; purchaseDealId: string; supplierId: string; channel: SupplierChannel;
  supplierWallet: string | null; supplierChain: string | null; supplierBankAccountId: string | null;
  currency: string | null; bankId: string | null;
  /** The sale's escrow deal id: where the carve-outs are read. */
  escrowDealId: string;
  /** The supplier rows still owed, in seq order, each with its sale milestone's release transaction. */
  due: DueRow[];
}

export interface SupplierPayDeps {
  context(saleDealId: string): Promise<SupplierPayContext | null>;
  /** The rider's payee, the release nonce and the carve-out of milestone `seq` (throws when the chain cannot be read). */
  carveOut(escrowDealId: string, seq: number): Promise<CarveOutOnChain>;
  /** The hot wallet's address: the rider's payee. */
  collectionAddress: string;
  decimals: number;
  redemption: RedemptionOf;
  wireProblem(ctx: SupplierPayContext): Promise<AccountProblem | null>;
  /** repo.paySupplierRow: false when the row is no longer DUE (paid meanwhile) or the link is gone. */
  pay(saleDealId: string, row: DueRow, collectRef: string, write: (tx: LedgerTx) => Promise<string>): Promise<boolean>;
  salesWithDue(): Promise<string[]>;
  /** B2B_CARVEOUT_MISMATCH on the platform log. */
  mismatchAlarm(saleDealId: string, seq: number): Promise<unknown>;
  /** B2B_CARVE_OUT_PAID on the platform log (best effort). */
  paidAudit(ctx: SupplierPayContext, row: DueRow, ref: string): Promise<unknown>;
  log(msg: string, detail?: unknown): void;
  now?: () => number;
  sink?: TxSink;
}

export type PayOutcome = 'PAID' | 'NOT_DUE' | 'NOT_RELEASED' | 'MISMATCH';

/** Mismatches already alarmed, by sale and seq: said once per process (the audit is the record). */
const alarmed = new Set<string>();

export async function paySupplierRow(d: SupplierPayDeps, saleDealId: string, seq: number): Promise<PayOutcome> {
  const ctx = await d.context(saleDealId);
  const row = ctx?.due.find((r) => r.seq === seq);
  if (!ctx || !row) return 'NOT_DUE';
  const verdict = carveOutVerdict(await d.carveOut(ctx.escrowDealId, seq), row, d.collectionAddress);
  if (verdict === 'NOT_RELEASED') return verdict;
  if (verdict === 'MISMATCH') {
    const key = `${saleDealId}:${seq}`;
    if (!alarmed.has(key)) {
      d.log("ALARM: a back-to-back carve-out on chain differs from the supplier's DUE row; not paid", { saleDealId, seq });
      await d.mismatchAlarm(saleDealId, seq).then(() => alarmed.add(key), (e) => d.log('back-to-back: the carve-out mismatch alarm was not recorded; tried again next pass', { saleDealId, seq, error: String(e) }));
    }
    return verdict;
  }
  const collectRef = carveOutRef(ctx.escrowDealId, seq);
  const redemption = await supplierRedemption(ctx, row, collectRef, d.redemption);
  const wireProblem = ctx.channel === 'WIRE' ? await d.wireProblem(ctx) : null;
  const write = supplierWriter(ctx, {
    decimals: d.decimals, hotWallet: d.collectionAddress, nowMs: (d.now ?? Date.now)(), redemption, wireProblem, collectRef,
  }, d.sink);
  let ref = '';
  const paid = await d.pay(saleDealId, row, collectRef, async (tx) => { ref = await write(tx, row); return ref; });
  if (!paid) return 'NOT_DUE';
  await d.paidAudit(ctx, row, ref).catch((e) => d.log('back-to-back: a supplier was paid but its audit record was not written', { saleDealId, seq, error: String(e) }));
  return 'PAID';
}

/** Every DUE supplier row whose carve-out the chain shows paid: one sale's failure does not stop the others. */
export async function payDueSuppliers(d: SupplierPayDeps): Promise<{ paid: number }> {
  let paid = 0;
  for (const saleDealId of await d.salesWithDue()) {
    try {
      const ctx = await d.context(saleDealId);
      for (const row of ctx?.due ?? []) {
        if ((await paySupplierRow(d, saleDealId, row.seq)) === 'PAID') paid++;
      }
    } catch (e) {
      d.log("back-to-back: a supplier's payment failed; retried next pass", { saleDealId, error: String(e) });
    }
  }
  return { paid };
}
```

- [ ] **Step 4: Repository methods**

In `src/deal.repository.ts`, in the back-to-back section (before `completePurchaseOfSale`), add:

```ts
  /** A linked sale's supplier payments (b2b/supplier-pay.ts); null when the sale has no active or closed link. */
  async supplierPayContext(saleDealId: string): Promise<SupplierPayContext | null> {
    const [link] = await db.select().from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.saleDealId, saleDealId), inArray(schema.dealLinks.state, ['ACTIVE', 'CLOSED']))).limit(1);
    if (!link?.supplierChannel) return null;
    const d = schema.deals;
    const [sale] = await db.select({ currency: d.currency, bankId: d.bankId, escrowContractId: d.escrowContractId }).from(d).where(eq(d.id, saleDealId));
    const [purchase] = await db.select({
      sellerId: d.sellerId, sellerPayoutWallet: d.sellerPayoutWallet, chain: d.chain, sellerBankAccountId: d.sellerBankAccountId,
    }).from(d).where(eq(d.id, link.purchaseDealId));
    if (!sale?.escrowContractId || !purchase?.sellerId) return null;
    const p = schema.b2bSupplierPayouts;
    const rows = await db.select().from(p).where(and(eq(p.saleDealId, saleDealId), eq(p.status, 'DUE'))).orderBy(asc(p.seq));
    const m = schema.milestones;
    const ms = await db.select({ seq: m.seq, txHash: m.txHash }).from(m).where(eq(m.dealId, saleDealId));
    return {
      linkId: link.id, saleDealId, purchaseDealId: link.purchaseDealId, supplierId: purchase.sellerId,
      channel: link.supplierChannel as SupplierChannel,
      supplierWallet: purchase.sellerPayoutWallet ?? null, supplierChain: purchase.chain ?? null,
      supplierBankAccountId: purchase.sellerBankAccountId ?? null, currency: sale.currency ?? null, bankId: sale.bankId ?? null,
      escrowDealId: sale.escrowContractId,
      due: rows.map((r) => ({ id: r.id, seq: r.seq, amount: BigInt(r.amount), releaseTx: ms.find((x) => x.seq === r.seq)?.txHash ?? null })),
    };
  }

  /**
   * Pay one DUE supplier row (b2b/supplier-pay.ts), in one transaction on the locked link and row: `write` records the
   * money by the supplier's channel, the row becomes PAID under its reference, its purchase milestone PAID (from
   * RELEASED only: a purchase refunded meanwhile keeps REFUNDED), and the purchase completes if its sale has and every
   * purchase milestone is PAID. False when the row is no longer DUE or the link is gone: written by another caller.
   */
  async paySupplierRow(saleDealId: string, row: { id: string; seq: number }, collectRef: string, write: (tx: LedgerTx) => Promise<string>): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [link] = await tx.select().from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, saleDealId), inArray(schema.dealLinks.state, ['ACTIVE', 'CLOSED']))).for('update').limit(1);
      if (!link) return false;
      const p = schema.b2bSupplierPayouts;
      const [due] = await tx.select().from(p).where(and(eq(p.id, row.id), eq(p.status, 'DUE'))).for('update').limit(1);
      if (!due) return false;
      const ref = await write(tx);
      const now = new Date();
      await tx.update(p).set({ status: 'PAID', ref, collectRef, paidAt: now }).where(and(eq(p.id, row.id), eq(p.status, 'DUE')));
      await tx.update(schema.milestones).set({ state: 'PAID', updatedAt: now })
        .where(and(eq(schema.milestones.dealId, link.purchaseDealId), eq(schema.milestones.seq, due.seq), eq(schema.milestones.state, 'RELEASED')));
      await this.completePurchaseIfPaidInTx(tx, link);
      return true;
    });
  }

  /** Sales with a supplier row still DUE: what the rails pass pays (b2b/supplier-pay.ts payDueSuppliers). */
  async salesWithDueSupplierRows(): Promise<string[]> {
    const p = schema.b2bSupplierPayouts;
    const rows = await db.selectDistinct({ saleDealId: p.saleDealId }).from(p).where(eq(p.status, 'DUE'));
    return rows.map((r) => r.saleDealId);
  }

  /**
   * Carve-outs the escrow paid into the hot wallet that no supplier was paid from yet: the DUE rows (one exists only
   * once its release is recorded). A public fiat sale's are in its currency's mirror token, not the USDC mirror's.
   */
  async b2bSupplierDueInHotWallet(): Promise<bigint> {
    const rows = await db.execute(sql`
      SELECT coalesce(sum(p.amount::numeric), 0)::text AS due
      FROM b2b_supplier_payouts p JOIN deals d ON d.id = p.sale_deal_id
      WHERE p.status = 'DUE' AND d.rail <> 'FIAT'`);
    const [r] = rows as unknown as Array<{ due: string | null }>;
    return BigInt(r?.due ?? '0');
  }
```

Imports: `type SupplierPayContext` from `./b2b/supplier-pay`, `type SupplierChannel` (already imported for the split), `type LedgerTx` from `./accounts/ledger` (if not already). Remove `b2bHeldInHotWallet` (the reconciliation now reads the DUE term). The `deal.repository.split.test.ts` case "money held on links, in the hot wallet" is replaced by the new DUE test above.

- [ ] **Step 5: Live wiring, the release hook and the pass**

Create `src/b2b/supplier-pay-live.ts`:

```ts
import { hotWallet } from '../accounts/hot-wallet';
import type { DealRepository } from '../deal.repository';
import { accountProblem } from '../fiat/payouts';
import { securex } from '../securex.service';
import { NONCE } from '../securex/nonces';
import type { SupplierPayDeps } from './supplier-pay';
import type { RedemptionOf } from './writers';

/** The supplier payments wired to the live escrow, hot wallet and database. Null without a hot wallet or SecureX. */
export function liveSupplierPayDeps(repo: DealRepository, log: (m: string, x?: unknown) => void, decimals: number, redemption: RedemptionOf): SupplierPayDeps | null {
  const hw = hotWallet();
  const sx = securex()?.sx;
  if (!hw || !sx) return null;
  return {
    context: (id) => repo.supplierPayContext(id),
    carveOut: async (escrowDealId, seq) => {
      const nonce = NONCE.release(seq);
      const [rider, used, carve] = await Promise.all([sx.riderOf(escrowDealId), sx.nonceUsed(escrowDealId, 'Release', nonce), sx.carveOut(escrowDealId, nonce)]);
      return { payee: rider.payee, releaseNonceUsed: used, carveOut: carve };
    },
    collectionAddress: hw.address,
    decimals,
    redemption,
    wireProblem: async (c) => (c.supplierBankAccountId ? accountProblem(await repo.getBankAccount(c.supplierBankAccountId), c.supplierId, c.currency!) : 'MISSING'),
    pay: (saleId, row, collectRef, write) => repo.paySupplierRow(saleId, row, collectRef, write),
    salesWithDue: () => repo.salesWithDueSupplierRows(),
    // The platform log: both alarms name the sale, and its own history is its end buyer's to read.
    mismatchAlarm: (saleDealId, seq) => repo.recordAudit(null, 'system', 'B2B_CARVEOUT_MISMATCH', { saleDealId, seq }),
    paidAudit: (c, row, ref) => repo.recordAudit(null, 'system', 'B2B_CARVE_OUT_PAID', {
      saleDealId: c.saleDealId, purchaseDealId: c.purchaseDealId, seq: row.seq, channel: c.channel, ref,
    }),
    log,
  };
}
```

In `src/milestone-released.ts`:
1. Add to `MilestoneReleasedDeps`:

```ts
  /**
   * A back-to-back sale's release paid its supplier's carve-out into the hot wallet: pay the supplier's DUE row now
   * (b2b/supplier-pay.ts). Best effort: the rails pass pays whatever is left DUE. Absent: no back-to-back pairs here.
   */
  paySupplier?(dealId: string, seq: number): Promise<unknown>;
```

2. In `recordMilestoneReleased`, right after `markMilestoneReleased`:

```ts
  await d.paySupplier?.(dealId, m.seq).catch((e: any) => {
    d.warn({ dealId, seq: m.seq, err: e?.message }, 'back-to-back supplier payment deferred to the rails pass');
  });
```

3. Change the comment "A pass splitting the sale's last tranche after this completes the purchase on its own (repo.splitCollection)" to "A supplier payment made after this completes the purchase on its own (repo.paySupplierRow)".

In `src/server.ts`, in `milestoneReleasedDeps`, add:

```ts
  paySupplier: async (dealId, seq) => {
    const deal = await repo.get(dealId);
    if (deal?.b2bRole !== 'SALE') return;
    const d = liveSupplierPayDeps(repo, (m, x) => app.log.warn({ x }, m), (await securexEnv()).decimals, publicPayoutDeps(repo, securex()!.sx, () => {}, 0).redemption);
    if (d) await paySupplierRow(d, dealId, seq);
  },
```

Use the `publicPayoutDeps` import from `./rails/runtime` (already exported). Its `decimals` argument is irrelevant to `.redemption`.

In `src/rails/runtime.ts` `railsTick`, before the accounts pass block:

```ts
  // Back-to-back suppliers: pay each DUE row from the carve-out the escrow paid into the hot wallet (b2b/supplier-pay.ts).
  try {
    const pay = liveSupplierPayDeps(repo, log, decimals, publicPayoutDeps(repo, sx, log, decimals).redemption);
    if (pay) {
      const r = await payDueSuppliers(pay);
      if (r.paid) log('back-to-back suppliers paid', r);
    }
  } catch (e) { log('supplier payment pass failed', String(e)); }
```

In `src/accounts/hot-wallet-check.ts`:
- rename the input `b2bHeld` to `b2bSupplierDue`;
- rewrite the doc sentence: "back-to-back carve-outs the escrow paid into it whose supplier is not paid yet (deal.repository.ts b2bSupplierDueInHotWallet)".

In `src/server.ts` (the bridge map):
- `const b2bSupplierDue = await repo.b2bSupplierDueInHotWallet();`, with the comment "and the back-to-back carve-outs not paid to a supplier yet (b2b/supplier-pay.ts)";
- pass it to `hotWalletAgainstAccounts`;
- the JSON field becomes `b2bSupplierDueInHotWallet: f(b2bSupplierDue)`.

- [ ] **Step 6: Run**

Run: `npx jest src/b2b src/deal.repository.split.test.ts src/milestone-released.test.ts src/accounts && npx tsc --noEmit -p .`
Expected: PASS, clean. The old split tests still pass: the split finds no DUE row any more once rows are paid at release, but its own fakes are unchanged until Task 7.

- [ ] **Step 7: Commit**

```bash
git add services/deal-engine/src/b2b/supplier-pay.ts services/deal-engine/src/b2b/supplier-pay.test.ts services/deal-engine/src/b2b/supplier-pay-live.ts services/deal-engine/src/b2b/writers.ts services/deal-engine/src/b2b/writers.test.ts services/deal-engine/src/deal.repository.ts services/deal-engine/src/deal.repository.split.test.ts services/deal-engine/src/milestone-released.ts services/deal-engine/src/milestone-released.test.ts services/deal-engine/src/rails/runtime.ts services/deal-engine/src/accounts/hot-wallet-check.ts services/deal-engine/src/accounts/hot-wallet-check.test.ts services/deal-engine/src/server.ts
git commit -m "A back-to-back supplier is paid from the carve-out the escrow paid into the hot wallet as soon as the release is recorded, proven by the spent release nonce and the carve-out on chain, once per row, and the rails pass pays whatever is left due"
```

---

### Task 7: Engine: the collection-time split is removed; the sale is collected like any other

**Files:**
- Delete (`git rm`): `services/deal-engine/src/b2b/sale-split.ts`, `src/b2b/account-split.ts`, `src/b2b/account-split.test.ts`, `src/b2b/released.ts`, `src/b2b/released.test.ts`, `src/b2b/live.ts`, `src/b2b/live.test.ts`, `src/b2b/split.ts`, `src/b2b/split.test.ts`, `src/b2b/fake-port.fixture.ts`
- Rename (`git mv`): `src/deal.repository.split.test.ts` to `src/deal.repository.b2b.test.ts`
- Create: `services/deal-engine/drizzle/0042_b2b_carveout.sql`
- Modify:
  - `drizzle/meta/_journal.json`, `src/db/schema.ts`, `src/deal.repository.ts`;
  - `src/b2b/writers.ts`, `src/b2b/view.ts`, `src/b2b/view.test.ts`, `src/b2b/routes.ts`, `src/b2b/routes.test.ts`;
  - `src/accounts/sweep.ts`, `src/accounts/sweep.test.ts`;
  - `src/rails/public-payouts.ts`, `src/rails/public-payouts.test.ts`, `src/rails/runtime.ts`, `src/rails/reserve.ts` (comment);
  - `src/fiat/payouts.ts`, `src/fiat/payouts.test.ts`, `src/fiat/runtime.ts`, `src/server.ts`.

**Interfaces:**
- Consumes: Task 6 (`supplierPayContext`, `paySupplierRow`).
- Produces:
  - `b2b/view.ts moneyAuditTarget(dealId: string, b2bRole: string | null | undefined, party: string): { dealId: string | null; extra: { saleDealId?: string } }`;
  - `repo.recordPartyMoneyAudit(dealId: string, party: string, actor: string, eventType: string, payload: Record<string, unknown>): Promise<unknown>`;
  - `accountsTick(repo, decimals, log, settleTopUps?)`: the `b2b` parameter is gone;
  - `PublicPayoutDeps.b2b`, `FiatPayoutDeps.b2b` and `forCurrency().saleChain` are gone;
  - `B2bRouteDeps.releasedToSeller` is gone.

- [ ] **Step 1: Write the failing tests**

`src/b2b/view.test.ts`, add:

```ts
describe("where a party's money event is written", () => {
  it("writes the seller's money on a back-to-back sale to the platform log, naming the sale", () => {
    expect(moneyAuditTarget('sale', 'SALE', 'SELLER')).toEqual({ dealId: null, extra: { saleDealId: 'sale' } });
  });
  it("keeps the end buyer's own, and every other deal's, on the deal", () => {
    expect(moneyAuditTarget('sale', 'SALE', 'BUYER')).toEqual({ dealId: 'sale', extra: {} });
    expect(moneyAuditTarget('d', null, 'SELLER')).toEqual({ dealId: 'd', extra: {} });
    expect(moneyAuditTarget('p', 'PURCHASE', 'SUPPLIER')).toEqual({ dealId: 'p', extra: {} });
  });
});
```

`src/accounts/sweep.test.ts`:
1. Delete the `describe('a secure back-to-back sale in the sweep', ...)` block and its imports (`AccountSplitDeps`, `fakeSplitPort`).
2. Add:

```ts
describe('a secure back-to-back sale in the sweep', () => {
  it("credits the trader's sale address as any seller's: what is there is the trader's alone (the escrow paid the supplier's share elsewhere)", async () => {
    const sale = { ...key('sale', 'SECURE', '0xTraderSale'), b2b_role: 'SALE' };
    balances.set('0xTraderSale', 200n);
    await accountsTick(repo([sale]), 6, () => {});
    expect(collected).toEqual([{ from: '0xTraderSale', amount: 200n }]);
    expect(credits.map((c) => [c.userId, c.kind])).toEqual([['u-seller', 'DEAL_RETURN']]);
  });
});
```

Adjust `key(...)`'s arguments, the subject id and the transfer fakes to this file's existing helpers: the expected credit is the seller's ordinary `DEAL_RETURN`, never `LOAN_REPAY`.

`src/rails/public-payouts.test.ts`:
1. Delete `describe('a public back-to-back sale in the public payout pass', ...)` and its imports (`SplitContext`, `fakeSplitPort`).
2. Add:

```ts
describe('a public back-to-back sale in the public payout pass', () => {
  it("pays the trader's sale address out to their wallet as any seller's, and writes that payout to the platform log, never the sale's", async () => {
    const w = world([key({ b2b_role: 'SALE' })], { '0xSellerAddr': 100_000n });
    expect(await publicPayoutsTick(w.deps)).toEqual({ queued: 1 });
    expect(w.rows.map((r) => [r.party, r.purpose, r.gross])).toEqual([['SELLER', 'PUBLIC_PAYOUT', '100000']]);
    expect(w.audits.filter((a) => a.type === 'PUBLIC_PAYOUT_QUEUED').map((a) => [a.dealId, (a.payload as any).saleDealId]))
      .toEqual([[null, 'd1']]);
  });

  it("keeps the end buyer's refund on the sale's own history", async () => {
    const w = world([buyerKey({ b2b_role: 'SALE' })], { '0xBuyerAddr': 50_000n }, 'Refunded');
    await publicPayoutsTick(w.deps);
    expect(w.audits.filter((a) => a.type === 'PUBLIC_REFUND_QUEUED').map((a) => a.dealId)).toEqual(['d1']);
  });
});
```

Use the file's existing `world`, `key`, `buyerKey`, address and deal-id fixtures. If `w.audits` entries carry the payload under another name, read it from there.

`src/fiat/payouts.test.ts`:
1. Delete `describe('a public fiat back-to-back sale in the fiat payout pass', ...)`.
2. Add the same two cases for the fiat pass: the trader's PAYOUT wire order on the sale; `FIAT_PAYOUT_QUEUED` written with `dealId` null and `saleDealId`; the buyer's refund kept on the sale.

`src/b2b/routes.test.ts`, in the record-release block:
1. Delete the cases on the released-to-seller sum ("chain short", "chain unreadable" when it refers to `releasedToSeller`) and the `releasedToSeller` fake.
2. The happy path's call order becomes nonce, tx, step-up, record, audit.
3. The audit payload is `{ saleDealId, seq, txHash }`.

`src/deal.repository.split.test.ts` (to be renamed):
1. Delete the `describe` blocks on `splitCollection` ("splitting a collected transfer of a linked sale") and their `SplitWriters` helper.
2. Keep "a sale completing after its last split" (rename it to "a sale completing after its supplier was paid"), the public payouts, the reserve rows, the loan cases, the linking cases and Task 6's cases.
3. Fix the `LINK` fixture: drop `b2bHeld`, `b2bSplitRefs`. Delete `carries()`.
4. Add:

```ts
describe("a party's money event", () => {
  it("goes to the platform log for a back-to-back sale's seller, and to the deal otherwise", async () => {
    const audits: unknown[][] = [];
    jest.spyOn(repo, 'recordAudit').mockImplementation(async (...a: unknown[]) => { audits.push(a); return undefined as any; });
    queue.push([{ b2bRole: 'SALE' }], [{ b2bRole: 'SALE' }]);
    await repo.recordPartyMoneyAudit('sale', 'SELLER', 'system', 'FIAT_WIRE_BURNED', { gross: '5' });
    await repo.recordPartyMoneyAudit('sale', 'BUYER', 'system', 'FIAT_WIRE_BURNED', { gross: '5' });
    expect(audits).toEqual([
      [null, 'system', 'FIAT_WIRE_BURNED', { gross: '5', saleDealId: 'sale' }],
      ['sale', 'system', 'FIAT_WIRE_BURNED', { gross: '5' }],
    ]);
  });
});
```

Run the touched suites. Expected: FAIL (`moneyAuditTarget`, `recordPartyMoneyAudit` missing; the passes still split).

- [ ] **Step 2: The migration and the schema**

Create `drizzle/0042_b2b_carveout.sql`:

```sql
-- The escrow pays a back-to-back supplier's share of each sale release straight to SettlX's collection address
-- (DealEscrow rider; docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md), so the trader's sale
-- address only ever holds the trader's money and is collected like any seller's. Nothing is split at collection any
-- more: no collected money is held on a link, and no collecting transfer needs recording as split.
ALTER TABLE deal_links DROP COLUMN b2b_held;
--> statement-breakpoint
ALTER TABLE deal_links DROP COLUMN b2b_split_refs;
```

Append to `drizzle/meta/_journal.json` (after the `0041_deal_fund_transfer` entry, keeping the file's formatting and EOL):

```json
    {
      "idx": 42,
      "version": "7",
      "when": 1793955600000,
      "tag": "0042_b2b_carveout",
      "breakpoints": true
    }
```

In `src/db/schema.ts`:
1. Remove `b2bHeld` and `b2bSplitRefs` (and their comments) from `dealLinks`.
2. Update the `b2bSupplierPayouts` doc comment: "DUE when the sale milestone is released (the escrow paid the carve-out into the hot wallet in that release); PAID once its ledger entry, withdrawal or wire order is written (b2b/supplier-pay.ts), `collectRef` the carve-out's reference."

- [ ] **Step 3: Delete the split and route the sale through the ordinary passes**

1. `git rm` the ten files listed above.

2. `src/b2b/writers.ts`:
   - delete `accountTraderWriter`, `publicTraderWriter`, `wireTraderWriter` and the `CollectedTransfer` / `./split` imports;
   - fix the header comment.

3. `src/b2b/view.ts`, add:

```ts
/**
 * Where a money event about `party` is written. The seller of a back-to-back sale is the trader, and the trader's
 * amounts in the sale's history would tell its end buyer the supplier's price (tranche minus the trader's part): those
 * go to the platform log, naming the sale. Everything else stays on its deal (spec 2026-11-26 D16).
 */
export function moneyAuditTarget(dealId: string, b2bRole: string | null | undefined, party: string): { dealId: string | null; extra: { saleDealId?: string } } {
  return b2bRole === 'SALE' && party === 'SELLER' ? { dealId: null, extra: { saleDealId: dealId } } : { dealId, extra: {} };
}
```

4. `src/deal.repository.ts`:
   - Delete `b2bSplitContext`, `splitCollection`, and their `./b2b/split` imports.
   - Fix the comments mentioning the split, `b2b_held` or `splitCollection`: `markMilestoneReleased`, `completePurchaseOfSale`, `publicReserveRows` ("Money a split holds on the link ... stays reserved" becomes "A carve-out in the hot wallet whose supplier row is still DUE stays reserved: it is still owed out of this deal."), and the eraser comments.
   - In `markMilestoneReleased` the comment says the supplier's row becomes DUE because the escrow paid the carve-out into the hot wallet in this release.
   - Add:

```ts
  /** A money event about `party` on `dealId`, where b2b/view.ts moneyAuditTarget puts it: a sale's trader's on the platform log. */
  async recordPartyMoneyAudit(dealId: string, party: string, actor: string, eventType: string, payload: Record<string, unknown>) {
    const [d] = await db.select({ b2bRole: schema.deals.b2bRole }).from(schema.deals).where(eq(schema.deals.id, dealId));
    const t = moneyAuditTarget(dealId, d?.b2bRole, party);
    return this.recordAudit(t.dealId, actor, eventType, { ...payload, ...t.extra });
  }
```

5. `src/accounts/sweep.ts`:
   - Delete the `splitLinkedSaleAccount` import, the `b2b` parameter and its doc line, and the whole `if (k.b2b_role === 'SALE' && k.subject_id === k.seller_id) { ... }` block.
   - In the header comment, drop "except a back-to-back sale's tranche, which is split with its supplier (b2b/account-split.ts)". Add instead: "A back-to-back sale's seller address is collected the same way: the escrow paid the supplier's share elsewhere (DealEscrow rider), so what is there is the trader's."
   - Fix the "nor a back-to-back sale's trader split above" comment to "nor a back-to-back sale's trader".

6. `src/rails/public-payouts.ts`:
   - Delete the `splitLinkedSale`, `publicTraderWriter`, `Redemption` (if unused) imports, `deps.b2b` and its doc, `splitSale`, `splitSeller`, `split`, and every `p !== splitSeller` / `p === splitSeller` condition. Every party now goes through `recordCollected`.
   - The planned moves use `sellerBalance: seller ? balances.get(seller.address)! : 0n`.
   - The close loop uses `balances.get(p.address) === 0n && !unrecorded.get(p.address)` for every party.
   - Replace the header paragraph on back-to-back with: "A back-to-back sale's seller address is the trader's, collected and paid out as any seller's: the escrow paid the supplier's share straight to the collection address (DealEscrow rider). Its payout events are written to the platform log, never to the sale, whose history the end buyer reads (b2b/view.ts moneyAuditTarget)."
   - Keep `b2b_role` on `PublicDealKey` (comment: "deals.b2b_role: where a SELLER payout event is written").
   - `PUBLIC_PAYOUT_QUEUED`/`PUBLIC_REFUND_QUEUED`, `PUBLIC_PAYOUT_BLOCKED` and `PUBLIC_COLLECT_CONFLICT` are written through:

```ts
const audited = (party: string, type: string, payload: Record<string, unknown>) => {
  const t = moneyAuditTarget(dealId, head.b2b_role, party);
  return repo.recordAudit(t.dealId, 'system', type, { ...payload, ...t.extra });
};
```

   (defined inside the per-deal loop, after `head` is known), replacing `repo.recordAudit(dealId, 'system', ...)` at those sites.

7. `src/fiat/payouts.ts`: the same removal (`splitLinkedSale`, `wireTraderWriter`, `deps.b2b`, `cur.saleChain`, `splitSale`, `splitSeller`), the same header rewrite, and the same `audited` helper for `FIAT_PAYOUT_QUEUED`/`FIAT_REFUND_QUEUED`, `FIAT_WIRE_DUST_KEPT` and `FIAT_COLLECT_CONFLICT`. `FiatPayoutDeps['forCurrency']`'s result type loses `saleChain`.

8. `src/fiat/runtime.ts`:
   - delete the `liveSaleSplitChain`/`liveSaleSplitRepo` import, `saleChain:` and `b2b:`;
   - `FIAT_WIRE_BURNED` and `FIAT_WIRE_REISSUED` are written with `repo.recordPartyMoneyAudit(o.dealId, o.party, 'system', ...)`;
   - `FIAT_WIRE_ORDER_HELD`/`REQUEUED` carry no amount and stay as they are.

9. `src/rails/runtime.ts`:
   - delete the `AccountSplitDeps` and `b2b/live` imports, the `b2b` construction in `railsTick`, its comment, and the `b2b:` entry of `publicPayoutDeps`;
   - `accountsTick(repo, decimals, log, settleTopUps)` loses its last argument;
   - `publicPayoutDeps`'s `decimals` parameter is now unused: remove it from the signature and from every caller (`grep -n "publicPayoutDeps(" src`), including Task 6's two calls.

10. `src/server.ts`:
    - delete the `liveSaleSplitChain` import and the `releasedToSeller:` dep of `registerB2bRoutes`;
    - `FIAT_WIRE_SENT` and `FIAT_WIRE_RETURNED` are written with `repo.recordPartyMoneyAudit(order.dealId, order.party, u.sub, ...)`.

11. `src/b2b/routes.ts`:
    - delete `releasedToSeller` from `B2bRouteDeps`, and the sum block in record-release (from `const ms = await d.repo.listMilestones(sale.id);` through the `RELEASE_NOT_ON_CHAIN` sum refusal);
    - the audit payload becomes `{ saleDealId: sale.id, seq: n, txHash }`;
    - remove the imports this leaves unused (`releasedInDb`, `trancheOf`, `ethers` if unused);
    - rewrite the route's doc comment: "SettlX records a sale release the escrow made whose bookkeeping failed afterwards (the platform alarm B2B_RELEASE_UNRECORDED, b2b/unrecorded.ts). Nothing else records it: the release nonce is spent, so the release routes cannot run again, and the supplier's carve-out sits unattributed in the hot wallet until it is recorded. The bookkeeping is the release routes' own (recordMilestoneReleased: the milestone RELEASED, the supplier's row DUE and paid), run only for a milestone not recorded as released, and only when the chain, read failing closed, shows it: the escrow consumed that milestone's release nonce, and the operator's transaction is that release (b2b/release-proof.ts)."

12. `src/rails/reserve.ts`: fix the comment mentioning held money the same way as `publicReserveRows`.

13. `git mv src/deal.repository.split.test.ts src/deal.repository.b2b.test.ts` and fix its header comment (what it tests now: the supplier payment transaction, purchase completion, the hot-wallet and reserve reads, the money audit target, linking).

- [ ] **Step 4: Nothing left behind**

Run: `cd services/deal-engine && grep -rn "sale-split\|account-split\|b2b/released\|b2b/live'\|b2b/split\|fake-port\|splitCollection\|b2bSplitContext\|b2bHeld\|b2b_held\|b2bSplitRefs\|b2b_split_refs\|B2B_TRANCHE_DIVERTED\|B2B_SPLIT\b\|releasedToSeller\|CHAIN_AHEAD" src drizzle/0042_b2b_carveout.sql`
Expected: only migration 0039 (history; never edited) and the new migration's comment, if any. `e2e-b2b.ts` is Task 10's, so a hit there is expected until then. Fix anything else.

- [ ] **Step 5: Run**

Run: `npx jest && npx tsc --noEmit -p .`
Expected: the whole suite passes (the deleted suites are gone), typecheck clean.

- [ ] **Step 6: Commit**

```bash
git rm services/deal-engine/src/b2b/sale-split.ts services/deal-engine/src/b2b/account-split.ts services/deal-engine/src/b2b/account-split.test.ts services/deal-engine/src/b2b/released.ts services/deal-engine/src/b2b/released.test.ts services/deal-engine/src/b2b/live.ts services/deal-engine/src/b2b/live.test.ts services/deal-engine/src/b2b/split.ts services/deal-engine/src/b2b/split.test.ts services/deal-engine/src/b2b/fake-port.fixture.ts
git add services/deal-engine/drizzle/0042_b2b_carveout.sql services/deal-engine/drizzle/meta/_journal.json services/deal-engine/src/db/schema.ts services/deal-engine/src/deal.repository.ts services/deal-engine/src/deal.repository.b2b.test.ts services/deal-engine/src/b2b/writers.ts services/deal-engine/src/b2b/writers.test.ts services/deal-engine/src/b2b/view.ts services/deal-engine/src/b2b/view.test.ts services/deal-engine/src/b2b/routes.ts services/deal-engine/src/b2b/routes.test.ts services/deal-engine/src/accounts/sweep.ts services/deal-engine/src/accounts/sweep.test.ts services/deal-engine/src/rails/public-payouts.ts services/deal-engine/src/rails/public-payouts.test.ts services/deal-engine/src/rails/runtime.ts services/deal-engine/src/rails/reserve.ts services/deal-engine/src/fiat/payouts.ts services/deal-engine/src/fiat/payouts.test.ts services/deal-engine/src/fiat/runtime.ts services/deal-engine/src/server.ts
git status --short
git commit -m "A back-to-back sale's seller address is collected like any seller's now that the escrow pays the supplier's share elsewhere: the collection-time split, its chain-ahead guard, its held money and the divert alarm are gone, and the trader's payout events go to the platform log, never the sale's history"
```

Check `git status --short` before committing: the `git mv` rename must show as `R`, and nothing unrelated may be staged.

---

### Task 8: Engine: release-unrecorded alarm on nonces; erasure without the trader address; refusal reasons

**Files:**
- Create: `services/deal-engine/src/b2b/unrecorded.ts`, `src/b2b/unrecorded.test.ts`
- Modify:
  - `src/b2b/supplier-pay-live.ts`, `src/b2b/eraser.ts`, `src/b2b/eraser.test.ts`;
  - `src/rails/eraser.ts`, `src/rails/eraser.test.ts`, `src/rails/runtime.ts`, `src/rails/runtime.erase.test.ts`;
  - `src/deal.repository.ts`, `src/deal.repository.guards.test.ts`;
  - `src/b2b/refusals.ts`, `src/b2b/lifecycle.ts`, `src/modes-guards.ts`, `src/securex/party-permit.ts` (messages only, if it words the B2B return permit).

**Interfaces:**
- Produces:
  - `b2b/unrecorded.ts`:
    - `RELEASE_UNRECORDED_PASSES = 20`;
    - `interface UnrecordedDeps { salesToWatch(): Promise<Array<{ saleDealId: string; escrowDealId: string; seqs: number[] }>>; releaseNonceUsed(escrowDealId: string, seq: number): Promise<boolean>; alarm(saleDealId: string, seq: number): Promise<unknown>; log(m: string, x?: unknown): void }`;
    - `unrecordedReleases(d: Pick<UnrecordedDeps, 'releaseNonceUsed'>, escrowDealId: string, seqs: number[]): Promise<number[]>`;
    - `watchUnrecordedReleases(d: UnrecordedDeps): Promise<{ unrecorded: number }>`;
  - repository:
    - `salesToWatchForReleases()`;
    - `saleReleasesOfPurchase(purchaseId): Promise<{ escrowDealId: string; seqs: number[] } | null>`;
  - `PurchaseEraserDeps.saleReleaseUnrecorded(purchaseId): Promise<boolean>`;
  - `liveUnrecordedDeps(repo, log): UnrecordedDeps | null`.

- [ ] **Step 1: Write the failing tests**

Create `src/b2b/unrecorded.test.ts`:

```ts
import { RELEASE_UNRECORDED_PASSES, unrecordedReleases, watchUnrecordedReleases, type UnrecordedDeps } from './unrecorded';

function deps(used: Set<string>, over: Partial<UnrecordedDeps> = {}) {
  const alarms: Array<[string, number]> = [];
  const logs: string[] = [];
  const d: UnrecordedDeps = {
    salesToWatch: async () => [{ saleDealId: 'sale', escrowDealId: '0xe', seqs: [1, 2] }],
    releaseNonceUsed: async (_e, seq) => used.has(String(seq)),
    alarm: async (s, seq) => { alarms.push([s, seq]); },
    log: (m) => { logs.push(m); },
    ...over,
  };
  return { d, alarms, logs };
}

describe('a sale release on chain that the database never recorded', () => {
  it('is the milestones not recorded as released whose release nonce the escrow spent', async () => {
    expect(await unrecordedReleases(deps(new Set(['2'])).d, '0xe', [1, 2])).toEqual([2]);
  });

  it(`is alarmed once, after ${RELEASE_UNRECORDED_PASSES} passes, with an error in the log`, async () => {
    const w = deps(new Set(['1']));
    for (let i = 0; i < RELEASE_UNRECORDED_PASSES; i++) await watchUnrecordedReleases(w.d);
    expect(w.alarms).toEqual([]);
    await watchUnrecordedReleases(w.d);
    await watchUnrecordedReleases(w.d);
    expect(w.alarms).toEqual([['sale', 1]]);
    expect(w.logs.filter((l) => l.startsWith('ERROR'))).toHaveLength(1);
  });

  it('retries an alarm whose write failed, on the next pass', async () => {
    let fail = true;
    const used = new Set(['2']);
    const w = deps(used, { alarm: async () => { if (fail) throw new Error('db down'); } });
    for (let i = 0; i <= RELEASE_UNRECORDED_PASSES; i++) await watchUnrecordedReleases(w.d);
    fail = false;
    const ok = deps(used);
    w.d.alarm = ok.d.alarm;
    await watchUnrecordedReleases(w.d);
    expect(ok.alarms).toEqual([['sale', 2]]);
  });

  it('reads nothing on a chain read that fails, and says so', async () => {
    const w = deps(new Set(), { releaseNonceUsed: async () => { throw new Error('rpc'); } });
    await expect(watchUnrecordedReleases(w.d)).resolves.toEqual({ unrecorded: 0 });
    expect(w.logs.some((l) => l.includes('could not be read'))).toBe(true);
  });
});
```

In `src/rails/eraser.test.ts`:
1. Delete the cases on `held` and `saleAddressOpen`.
2. Keep the DUE and the SALE-link cases.
3. Add that a `links` entry without `held` is read as before.

In `src/b2b/eraser.test.ts`, add:
- a purchase whose sale has a release on chain not recorded waits, with the reason "a release of its sale is on chain but not recorded";
- a `saleReleaseUnrecorded` that throws leaves the purchase unerased and logs "erase failed, will retry".

In `src/deal.repository.guards.test.ts`, delete the assertions on `saleAddressOpen` and on `held` in `pairLinksForErase`. Add, for `saleReleasesOfPurchase`: it reads the purchase's link (not CANCELLED), the sale's escrow id and its milestones whose state is not RELEASED.

Run: `npx jest src/b2b/unrecorded.test.ts src/rails/eraser.test.ts src/b2b/eraser.test.ts src/deal.repository.guards.test.ts`. Expected: FAIL.

- [ ] **Step 2: Implement the watcher**

Create `src/b2b/unrecorded.ts`:

```ts
/**
 * A back-to-back sale release the escrow made whose bookkeeping failed afterwards (a crash, a database error after
 * the release landed): nothing retries it, because the release nonce is spent and the release routes cannot run
 * again. The supplier's carve-out then sits in the hot wallet with no DUE row, and the purchase never completes.
 * Each pass reads, for every sale of a live pair, the release nonce of each milestone not recorded as released; one
 * spent for RELEASE_UNRECORDED_PASSES passes (15 s each, about 5 minutes) is told once to the operators, by an error
 * in the log and the platform audit B2B_RELEASE_UNRECORDED, to record it (POST
 * /v1/admin/deals/:id/milestones/:seq/record-release). A failed alarm write is tried again next pass.
 */
export const RELEASE_UNRECORDED_PASSES = 20;

export interface UnrecordedDeps {
  /** Sales of pairs not erased yet (links ACTIVE or CLOSED), with their escrow id and their milestones not RELEASED. */
  salesToWatch(): Promise<Array<{ saleDealId: string; escrowDealId: string; seqs: number[] }>>;
  /** The escrow's Release-domain nonce of milestone `seq` (NONCE.release). Throws when it cannot be read. */
  releaseNonceUsed(escrowDealId: string, seq: number): Promise<boolean>;
  /** B2B_RELEASE_UNRECORDED on the platform log, written once (repo.platformAuditHas). */
  alarm(saleDealId: string, seq: number): Promise<unknown>;
  log(msg: string, detail?: unknown): void;
}

const passes = new Map<string, number>();
const alarmed = new Set<string>();

export async function unrecordedReleases(d: Pick<UnrecordedDeps, 'releaseNonceUsed'>, escrowDealId: string, seqs: number[]): Promise<number[]> {
  const out: number[] = [];
  for (const seq of seqs) if (await d.releaseNonceUsed(escrowDealId, seq)) out.push(seq);
  return out;
}

export async function watchUnrecordedReleases(d: UnrecordedDeps): Promise<{ unrecorded: number }> {
  let unrecorded = 0;
  const seen = new Set<string>();
  for (const s of await d.salesToWatch()) {
    let found: number[];
    try {
      found = await unrecordedReleases(d, s.escrowDealId, s.seqs);
    } catch (e) {
      d.log("back-to-back: a sale's release nonces could not be read; checked again next pass", { saleDealId: s.saleDealId, error: String(e) });
      for (const seq of s.seqs) seen.add(`${s.saleDealId}:${seq}`);
      continue;
    }
    for (const seq of found) {
      const key = `${s.saleDealId}:${seq}`;
      seen.add(key);
      unrecorded++;
      const n = (passes.get(key) ?? 0) + 1;
      passes.set(key, n);
      if (n <= RELEASE_UNRECORDED_PASSES || alarmed.has(key)) continue;
      d.log('ERROR: a back-to-back sale release made on chain is not recorded in the database; its supplier is not paid until an operator records it', { saleDealId: s.saleDealId, seq, passes: n });
      try {
        await d.alarm(s.saleDealId, seq);
        alarmed.add(key);
      } catch (e) {
        d.log('back-to-back: the release-unrecorded alarm was not recorded; tried again next pass', { saleDealId: s.saleDealId, seq, error: String(e) });
      }
    }
  }
  // A release now recorded, or a sale no longer watched, starts from zero.
  for (const key of [...passes.keys()]) if (!seen.has(key)) { passes.delete(key); alarmed.delete(key); }
  return { unrecorded };
}
```

In `src/deal.repository.ts`, add:

```ts
  /** b2b/unrecorded.ts: sales of pairs not erased yet, their escrow id and their milestones not recorded as released. */
  async salesToWatchForReleases(): Promise<Array<{ saleDealId: string; escrowDealId: string; seqs: number[] }>> {
    const rows = await db.execute(sql`
      SELECT s.id AS sale, s.escrow_contract_id AS escrow, array_agg(m.seq ORDER BY m.seq) AS seqs
      FROM deal_links l JOIN deals s ON s.id = l.sale_deal_id JOIN milestones m ON m.deal_id = s.id
      WHERE l.state IN ('ACTIVE', 'CLOSED') AND s.escrow_contract_id IS NOT NULL AND m.state <> 'RELEASED'
      GROUP BY s.id, s.escrow_contract_id`);
    return (rows as unknown as Array<{ sale: string; escrow: string; seqs: number[] }>)
      .map((r) => ({ saleDealId: r.sale, escrowDealId: r.escrow, seqs: r.seqs.map(Number) }));
  }

  /** The purchase eraser's check (b2b/eraser.ts): its sale's escrow and milestones not recorded as released, or null. */
  async saleReleasesOfPurchase(purchaseId: string): Promise<{ escrowDealId: string; seqs: number[] } | null> {
    const rows = await db.execute(sql`
      SELECT s.escrow_contract_id AS escrow, coalesce(array_agg(m.seq) FILTER (WHERE m.state <> 'RELEASED'), '{}') AS seqs
      FROM deal_links l JOIN deals s ON s.id = l.sale_deal_id LEFT JOIN milestones m ON m.deal_id = s.id
      WHERE l.purchase_deal_id = ${purchaseId} AND l.state <> 'CANCELLED' AND s.escrow_contract_id IS NOT NULL
      GROUP BY s.escrow_contract_id`);
    const [r] = rows as unknown as Array<{ escrow: string; seqs: number[] }>;
    return r ? { escrowDealId: r.escrow, seqs: r.seqs.map(Number) } : null;
  }
```

Then:
- Delete `saleAddressOpenForErase` and the `saleAddressOpen` reads in `owedBeforeEraseOf` and `eraseDeal`.
- `pairLinksForErase` selects `side` and `state` only (drop `l.b2b_held AS held`), and its return type drops `held`.
- Fix the `eraseDeal` comment that said links are "locked as a split locks them (splitCollection)": they are locked as `paySupplierRow` locks them.

In `src/b2b/supplier-pay-live.ts`, add:

```ts
/** The release-unrecorded watch on the live escrow (b2b/unrecorded.ts). Null without SecureX. */
export function liveUnrecordedDeps(repo: DealRepository, log: (m: string, x?: unknown) => void): UnrecordedDeps | null {
  const sx = securex()?.sx;
  if (!sx) return null;
  return {
    salesToWatch: () => repo.salesToWatchForReleases(),
    releaseNonceUsed: (escrowDealId, seq) => sx.nonceUsed(escrowDealId, 'Release', NONCE.release(seq)),
    // The count is in memory, so a restart counts again: an alarm already logged for this release is not written twice.
    alarm: async (saleDealId, seq) => {
      const payload = { saleDealId, seq };
      if (await repo.platformAuditHas('B2B_RELEASE_UNRECORDED', payload)) return;
      await repo.recordAudit(null, 'system', 'B2B_RELEASE_UNRECORDED', payload);
    },
    log,
  };
}
```

Check that `platformAuditHas` compares a numeric `seq` correctly (it compares the opened payload's fields; if it stringifies, pass `seq` as it compares).

- [ ] **Step 3: Erasure**

`src/rails/eraser.ts`:
1. In `OwedBeforeErase`, `links` becomes `Array<{ side: 'SALE' | 'PURCHASE'; state: string }>`, with the comment: "A sale waits while any link of it is there: its purchase is erased first and takes the link with it, so the purchase's compliance record still reads the pair."
2. Delete `saleAddressOpen` and its doc.
3. In `owedBeforeErase`, delete the `held` line and the `saleAddressOpen` line.
4. Fix the function's comment: drop "money a split holds" and "a pair whose sale could still be collected".

`src/b2b/eraser.ts`:
1. Add to `PurchaseEraserDeps`:

```ts
  /**
   * A release of its sale is on chain but not recorded (b2b/unrecorded.ts): the supplier's carve-out is in the hot
   * wallet with no DUE row yet, and erasing would take the link and the payout rows its recording needs. Throws when
   * the chain cannot be read: the purchase then waits.
   */
  saleReleaseUnrecorded(purchaseId: string): Promise<boolean>;
```

2. In `eraseClosedPurchases`, after the `owedBeforeErase` check: `if (await d.saleReleaseUnrecorded(c.id)) { waits(c.id, 'a release of its sale is on chain but not recorded'); continue; }`.
3. Rewrite the module comment's guard list: the trader address is no longer waited on; the unrecorded release is.

`src/rails/runtime.ts`:
1. In the `eraseClosedPurchases` wiring, add:

```ts
    saleReleaseUnrecorded: async (id) => {
      const s = await repo.saleReleasesOfPurchase(id);
      return !!s && (await unrecordedReleases({ releaseNonceUsed: (e, seq) => sx.nonceUsed(e, 'Release', NONCE.release(seq)) }, s.escrowDealId, s.seqs)).length > 0;
    },
```

2. In `railsTick`, after the supplier payment pass:

```ts
  // A back-to-back release on chain whose bookkeeping failed: told to the operators (b2b/unrecorded.ts).
  try {
    const w = liveUnrecordedDeps(repo, log);
    if (w) await watchUnrecordedReleases(w);
  } catch (e) { log('release-unrecorded watch failed', String(e)); }
```

In `src/rails/runtime.erase.test.ts`, add `saleReleaseUnrecorded` to whatever the wiring test asserts about the purchase eraser's deps (it checks the wiring runs once).

- [ ] **Step 4: The two kept refusals, with their new reason (D15)**

`src/b2b/refusals.ts`:
- `SALE_WITHDRAWAL_REFUSED`:
  - comment: "The trader is paid by SettlX's collection of the sale address, never by a withdrawal: the trader's amounts would otherwise enter the sale's history, which the end buyer reads, and tranche minus them is the supplier's price (spec 2026-11-26 D15)";
  - `error`: `"the escrow pays your supplier's share of each tranche directly; SettlX collects the rest and pays it to you: nothing is withdrawn from the sale's deal address"`.

`src/modes-guards.ts`, the `permitRequired` comment for `B2B_RETURN_PERMIT_REQUIRED`: the permit is how SettlX collects the trader's share, the only way the trader's money leaves the sale address (same reason as above). `src/securex/party-permit.ts`: if it words this case, the message is `"sign the return permit before accepting: it lets SettlX collect your share of each tranche of this sale and pay it to you"`.

`src/b2b/lifecycle.ts` `dealAddressRefusal` comment: replace "the trader's address holds the supplier's money until the split collects it" with "the trader's address holds only the trader's money (the escrow pays the supplier's share elsewhere), and is collected by SettlX: never withdrawn, so the trader's amounts never enter the sale's history".

- [ ] **Step 5: Run**

Run: `npx jest && npx tsc --noEmit -p .`
Expected: PASS, clean.

- [ ] **Step 6: Commit**

```bash
git add services/deal-engine/src/b2b/unrecorded.ts services/deal-engine/src/b2b/unrecorded.test.ts services/deal-engine/src/b2b/supplier-pay-live.ts services/deal-engine/src/b2b/eraser.ts services/deal-engine/src/b2b/eraser.test.ts services/deal-engine/src/rails/eraser.ts services/deal-engine/src/rails/eraser.test.ts services/deal-engine/src/rails/runtime.ts services/deal-engine/src/rails/runtime.erase.test.ts services/deal-engine/src/deal.repository.ts services/deal-engine/src/deal.repository.guards.test.ts services/deal-engine/src/b2b/refusals.ts services/deal-engine/src/b2b/lifecycle.ts services/deal-engine/src/modes-guards.ts
git commit -m "A back-to-back release on chain that the database never recorded is found by its spent release nonce and told to the operators once, a purchase waits for it before it is erased, and nothing waits on the trader's sale address any more"
```

Add `services/deal-engine/src/securex/party-permit.ts` to the `git add` if Step 4 changed it.

---

### Task 9: Web: the trader signs the carve-out

**Files:**
- Modify: `apps/web/src/securex-sign.ts`, `src/api.ts`, `src/DealDetail.tsx`, `src/components/B2bSalePanel.tsx`, `src/locales/{en,fr,zh,uk,ru}.json`

**Interfaces:**
- Consumes: Task 4's `GET /v1/deals/:id/securex/sign/rider`, which answers `{ payload, address, party, rider: { payee, nonces: string[], amounts: string[], decimals } }`; the accept body's `riderSignature`.
- Produces: `signRider(dealId: string, purchase: Array<{ seq: number; purchase: string }>): Promise<string>`.

- [ ] **Step 1: The signing helper**

In `src/api.ts`, widen `securexSignPayload`'s answer type with `rider?: { payee: string; nonces: string[]; amounts: string[]; decimals: number }`.

In `src/securex-sign.ts`, add `'rider'` to `SecurexStep`, and:

```ts
/**
 * Accepting a back-to-back sale: approve the supplier's carve-out, the share of each tranche the escrow will pay
 * straight to SettlX for the supplier (DealEscrow rider). The server sends the message and the table it hashes; this
 * refuses to sign unless the table hashes to the message, names exactly this sale's milestones, and carries the
 * purchase amounts the trader sees on the page: the browser never signs a figure it was not shown.
 */
export async function signRider(dealId: string, purchase: Array<{ seq: number; purchase: string }>): Promise<string> {
  if (!isUnlocked()) throw new LockedError();
  await ensureReturnPermit(dealId);
  const got = await withDealKey(dealId, () => api.securexSignPayload(dealId, 'rider'));
  const r = got.rider;
  const bad = () => new Error("the supplier's share to sign does not match the purchase shown");
  if (!r || !Number.isInteger(r.decimals) || r.decimals < 0 || r.decimals > 36) throw bad();
  let nonces: bigint[], amounts: bigint[], shown: Map<bigint, bigint>;
  try {
    nonces = r.nonces.map((n) => BigInt(n));
    amounts = r.amounts.map((a) => BigInt(a));
    shown = new Map(purchase.map((p) => [100n + BigInt(p.seq), ethers.parseUnits(p.purchase, r.decimals)]));
  } catch { throw bad(); }
  const hash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint256[]', 'uint256[]'], [nonces, amounts]));
  if (hash !== got.payload.value.tableHash) throw bad();
  if (String(got.payload.value.payee).toLowerCase() !== r.payee.toLowerCase()) throw bad();
  if (nonces.length !== shown.size || nonces.some((n, i) => shown.get(n) !== amounts[i])) throw bad();
  return signTypedDataForDeal(dealId, got.payload.domain, got.payload.types, got.payload.value);
}
```

- [ ] **Step 2: Accepting**

In `src/DealDetail.tsx` `submitAccept`, after `const signed = await signedBody(deal, 'SELLER', 'activate');`:

```ts
      // A back-to-back sale: the trader approves the supplier's share of each tranche, paid by the escrow to SettlX.
      const sale = deal.backToBack && deal.b2b?.side === 'SALE' ? (deal.b2b as B2bSaleView) : null;
      const riderSignature = sale ? await signRider(id, (sale.margins ?? []).map((m) => ({ seq: m.seq, purchase: m.purchase }))) : undefined;
```

and add `...(riderSignature ? { riderSignature } : {}),` to the `api.acceptDeal` body. Import `signRider` and the `B2bSaleView` type. The error path already words `B2B_RIDER_SIGNATURE_REQUIRED` through `b2bRefusal` (Task 4 added it to `B2B_CODES`).

If `margins` is null (percentages do not add up), `signRider` throws "does not match". That is correct: such a sale cannot be accepted.

In `src/components/B2bSalePanel.tsx`, update the header comment where it says the trader's tranches are split at collection: "The escrow pays the supplier's share of each released milestone straight to SettlX (the rider the trader signed at acceptance), and SettlX pays the supplier from it; the trader is paid the rest like any seller."

- [ ] **Step 3: The two kept refusals' words (D15)**

Edit in place, `b2b.refusal`:
- en:
  - `"B2B_SALE_WITHDRAWAL_REFUSED": "The escrow pays your supplier's share of each tranche directly; SettlX collects the rest and pays it to you. Nothing is withdrawn from the sale's deal address.",`
  - `"B2B_RETURN_PERMIT_REQUIRED": "Sign the return permit with your key vault before accepting: it lets SettlX collect your share of each tranche of this sale and pay it to you.",`
- fr:
  - `"B2B_SALE_WITHDRAWAL_REFUSED": "L'entiercement paie directement la part de votre fournisseur sur chaque tranche ; SettlX encaisse le reste et vous le verse. Rien n'est retiré de l'adresse de la vente.",`
  - `"B2B_RETURN_PERMIT_REQUIRED": "Signez l'autorisation de retour avec votre coffre de clés avant d'accepter : elle permet à SettlX d'encaisser votre part de chaque tranche de cette vente et de vous la verser.",`
- zh:
  - `"B2B_SALE_WITHDRAWAL_REFUSED": "托管会在每笔分期款中直接支付您供应商的份额；其余部分由 SettlX 归集并支付给您。不能从该销售的交易地址提款。",`
  - `"B2B_RETURN_PERMIT_REQUIRED": "接受前请用您的密钥库签署回收授权：SettlX 凭此归集该销售每笔分期款中属于您的部分并支付给您。",`
- uk:
  - `"B2B_SALE_WITHDRAWAL_REFUSED": "Ескроу напряму сплачує частку вашого постачальника з кожного траншу; решту SettlX збирає і виплачує вам. З адреси угоди продажу нічого не виводиться.",`
  - `"B2B_RETURN_PERMIT_REQUIRED": "Перш ніж прийняти, підпишіть дозвіл на повернення своїм сховищем ключів: він дозволяє SettlX збирати вашу частку кожного траншу цього продажу і виплачувати її вам.",`
- ru:
  - `"B2B_SALE_WITHDRAWAL_REFUSED": "Эскроу напрямую выплачивает долю вашего поставщика из каждого транша; остаток SettlX собирает и выплачивает вам. С адреса сделки продажи ничего не выводится.",`
  - `"B2B_RETURN_PERMIT_REQUIRED": "Прежде чем принять, подпишите разрешение на возврат своим хранилищем ключей: оно позволяет SettlX собирать вашу долю каждого транша этой продажи и выплачивать её вам.",`

If a locale string elsewhere (e.g. `b2b.sale.*` intro or help text) says the supplier is paid "first" out of each collected tranche, reword it the same way: the escrow pays the supplier's share to SettlX at the release. To find them: `grep -n "first" apps/web/src/locales/en.json | grep -i "supplier"`, and the same keys in the four others.

- [ ] **Step 4: Run**

Run: `cd apps/web && npx tsc -b && SETTLX_BASE=app npm run build`
Then: `cd ../../services/deal-engine && npx jest src/error-code-coverage.test.ts`
Expected: clean build, coverage test passes.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/securex-sign.ts apps/web/src/api.ts apps/web/src/DealDetail.tsx apps/web/src/components/B2bSalePanel.tsx apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/zh.json apps/web/src/locales/uk.json apps/web/src/locales/ru.json
git commit -m "A trader accepting a back-to-back sale signs the supplier's carve-out in their browser only once its table hashes to the message and carries exactly the purchase amounts shown, and the sale's refusals say the escrow now pays the supplier's share directly"
```

---

### Task 10: E2E: `e2e-b2b.ts` and `e2e-loans.ts`

**Files:**
- Modify: `services/deal-engine/src/e2e-b2b.ts`, `services/deal-engine/src/e2e-loans.ts`

**Interfaces:**
- Consumes:
  - the sign route `rider` step (through `signStep(s, vault, dealId, 'rider')` in `securex/e2e-helpers.ts`, which fetches `/securex/sign/<action>`);
  - `securex()!.sx.riderOf`;
  - `hotWallet()` from `accounts/hot-wallet`;
  - the release receipt.

- [ ] **Step 1: e2e-b2b.ts**

1. **Header comment.** Rewrite the scenario summary:
   - drop "collecting and splitting the trader's tranches" and "nothing held";
   - each release's receipt pays the carve-out to the hot wallet and the rest to the trader;
   - the supplier is paid from the carve-out;
   - the trader is collected like any seller.
   - In "not driven here", drop the held-money and `B2B_TRANCHE_DIVERTED` lines and add: "a release unrecorded long enough to raise B2B_RELEASE_UNRECORDED (needs a crash between a release and its bookkeeping)".

2. **`traderAccepts`.** Also sign the rider:

```ts
async function traderAccepts(trader: Person, saleId: string, extra: Record<string, unknown> = {}, withPermit = true, withRider = true) {
  await registerKey(trader.s, trader.vault, saleId);
  const { signature } = await signStep(trader.s, trader.vault, saleId, 'activate');
  const rider = withRider ? (await signStep(trader.s, trader.vault, saleId, 'rider')).signature : undefined;
  const payoutPermit = withPermit ? await permit(trader, saleId) : undefined;
  return answer(trader.s, 'POST', `/v1/deals/${saleId}/accept`, {
    signature, ...extra, ...(rider ? { riderSignature: rider } : {}), ...(payoutPermit ? { payoutPermit } : {}),
  });
}
```

3. **`securePair`.** Before the existing permit refusal, add:

```ts
  await refusedWith('the trader cannot accept the sale without approving the supplier\'s carve-out', 409, 'B2B_RIDER_SIGNATURE_REQUIRED',
    traderAccepts(trader, saleId, {}, true, false));
```

   Do the same in the public pairs' acceptance (C, D) where the trader accepts.

4. **A check after `finalise`, in every pair:**

```ts
/** The escrow holds the supplier's carve-out: the hot wallet, the purchase amounts by release nonce, all still owed. */
async function riderOnChain(p: Pair, sp: Split) {
  const r = await securex()!.sx.riderOf(chainDealId(p.saleId));
  const want = [...sp.entries()].sort(([a], [b]) => a - b);
  check('the escrow holds the rider: the hot wallet, each purchase amount under its release nonce, all owed',
    r.payee.toLowerCase() === hotWallet()!.address.toLowerCase()
      && r.nonces.join() === want.map(([seq]) => String(100 + seq)).join()
      && r.amounts.join() === want.map(([, x]) => String(x.purchaseBase)).join()
      && r.outstanding === want.reduce((s, [, x]) => s + x.purchaseBase, 0n),
    JSON.stringify({ payee: r.payee, nonces: r.nonces.map(String), amounts: r.amounts.map(String), outstanding: String(r.outstanding) }));
}
```

   `Split` (from `splitOf`) is keyed by seq. If it carries its amounts in ledger display units, convert them to the token's base units with the script's `decimals`, or extend `splitOf` with `purchaseBase`/`trancheBase` in base units.

5. **A check after every release**, in `release(...)` or after it, reading the release transaction. The cosign route's answer or the sale milestone's `txHash` from `repo.listMilestones` gives it:

```ts
/** The release paid the carve-out to the hot wallet and the rest to the trader's address, in the same transaction. */
async function carveOutPaid(p: Pair, seq: number, carve: bigint, tranche: bigint) {
  const m = (await repo.listMilestones(p.saleId)).find((x: any) => x.seq === seq);
  const receipt = await hotWallet()!.provider.getTransactionReceipt(m!.txHash);
  const T = ethers.id('Transfer(address,address,uint256)');
  const escrow = securex()!.escrow.toLowerCase();
  const pad = (a: string) => ethers.zeroPadValue(a, 32).toLowerCase();
  const moved = (to: string) => receipt!.logs.filter((l) => l.topics[0] === T && l.topics[1].toLowerCase() === pad(escrow) && l.topics[2].toLowerCase() === pad(to))
    .reduce((s, l) => s + BigInt(l.data), 0n);
  const trader = (await dealWallet(p.trader, p.saleId)).address;
  const carvedLog = receipt!.logs.some((l) => l.address.toLowerCase() === escrow && l.topics[0] === ethers.id('CarveOutPaid(bytes32,uint256)'));
  check(`milestone ${seq}: the escrow paid ${carve} to the hot wallet and ${tranche - carve} to the trader, with CarveOutPaid`,
    moved(hotWallet()!.address) === carve && moved(trader) === tranche - carve && carvedLog,
    `hot ${moved(hotWallet()!.address)}, trader ${moved(trader)}, CarveOutPaid ${carvedLog}`);
}
```

   Use the provider and deal-wallet helpers this script already has (`dealWallet` from e2e-helpers derives the party's deal address; if it takes other arguments, use its own signature). After it, wait for the supplier's row:

```ts
  const row = await waitFor(async () => (await db.select().from(schema.b2bSupplierPayouts)
    .where(and(eq(schema.b2bSupplierPayouts.purchaseDealId, p.purchaseId), eq(schema.b2bSupplierPayouts.seq, seq))))[0],
    (r) => r?.status === 'PAID', ROW_WAIT_MS);
  check(`milestone ${seq}: the supplier's row is PAID under the carve-out's reference`,
    !row.timedOut && row.value?.collectRef === `carveout:${chainDealId(p.saleId).toLowerCase()}:${100 + seq}`, JSON.stringify(row.value));
```

6. **Money and completion.**
   - `pairMoney`: drop `held` and `linkState`'s use for held; `showMoney` drops "held".
   - `PairWatch`: drop `maxHeld`; keep "never ahead of the margins released".
   - `completed`: drop the "nothing is left held on the link" check.
   - Scenario H: the out-of-order release is now paid at once. Replace the held-money note with: after milestone 2 released first, the supplier's row 2 is PAID and row 1 is still DUE (WAITING); after milestone 1, both PAID.

7. **Visibility.** Add to the end buyer's checks:

```ts
  const buyerEvents = (await audit(buyer.s, saleId)).map((e: any) => e.eventType);
  check("the end buyer's history of the sale holds no trader payout or carve-out event",
    !buyerEvents.some((t: string) => ['PUBLIC_PAYOUT_QUEUED', 'FIAT_PAYOUT_QUEUED', 'FIAT_WIRE_BURNED', 'FIAT_WIRE_SENT', 'B2B_RIDER_SET', 'B2B_CARVE_OUT_PAID'].includes(t)),
    buyerEvents.join(', '));
```

   In C and D, call it after the payouts settled, since they are public.

8. **G (erasure).** It now waits on no trader address. Keep its checks; drop any "trader address closed" precondition.

- [ ] **Step 2: e2e-loans.ts, scenario D**

1. The trader's acceptance adds the rider signature:

```ts
  const tRider = await signStep(trader.s, trader.vault, sale, 'rider');
  await must('the trader accepts the sale with their return permit and the carve-out', answer(trader.s, 'POST', `/v1/deals/${sale}/accept`, {
    signature: tAct.signature, riderSignature: tRider.signature, ...(tPermit ? { payoutPermit: tPermit } : {}),
  }), (r) => r.status === 200 && r.body?.state === 'ACCEPTED');
```

2. Rename the "milestone 1 is split" check to "milestone 1 pays the supplier from the carve-out and the trader their margin". The amounts stay 500.00 and 100.00.
3. Rename "the split never touched the loan" to "the carve-out and the trader's collection never touched the loan". Keep its assertions.

- [ ] **Step 3: Typecheck**

Run: `cd services/deal-engine && npx tsc --noEmit -p .`
Expected: clean. The scripts run on the devnet host in Task 11.

- [ ] **Step 4: Commit**

```bash
git add services/deal-engine/src/e2e-b2b.ts services/deal-engine/src/e2e-loans.ts
git commit -m "The back-to-back and loan end-to-end runs check the rider on the escrow, each release paying the carve-out to the hot wallet and the rest to the trader, the supplier paid under the carve-out's reference, the refusal without the trader's approval, and an end buyer's history with no trader payout in it"
```

---

### Task 11: Deploy on the devnet and run both e2e scripts

The executor does this from the PC, as for the earlier escrow redeploys. The procedure is recorded in `.superpowers/sdd/2026-11-16-inspections-outspection/progress.md` (Task 18 Step 1) and `.superpowers/sdd/2026-11-17-escrow-nonce-domains/progress.md` (Task 4). Never read or print key files or `.env`.

- [ ] **Step 1: Redeploy `DealEscrow` (chain repo, branch `b2b-escrow-carveout`)**

Through the ssh tunnel to the SecureX node (local port 18545, as before), from `D:/Sermium/private blockchain`:

```bash
OLD_ESCROW_ADDRESS=<the escrow SECUREX_ESCROW names now> I_UNDERSTAND_THIS_ORPHANS_DEALS=yes npx hardhat run scripts/upgrade-escrow.ts --network securex
```

Expected:
- the script prints the old escrow's deals and stranded balance (devnet: accepted), then the new address;
- "riderOf() answers — this build carries the supplier carve-out";
- the REGISTRAR_ROLE grants;
- "verified: the deployer can create deals = true".

Record the old and new addresses in the ledger.

- [ ] **Step 2: Deploy SettlX on the host**

As in the earlier deploys:
1. Back up the previous build (`settlx-prev`, `core-prev`).
2. Build `@securex/core` dist locally and copy it (the host cannot build it), with the chain repo `src` at this branch's head.
3. Deploy SettlX at `b2b-escrow-carveout`'s head, and `services/securex` built (`npx tsc -b`).
4. Back up `.env` as `.env.bak-escrow-<old prefix>`, then set `SECUREX_ESCROW` to the new address. Update `devnet.json` `contracts.escrow` too, if the host keeps one.
5. Apply the migrations: `cd services/deal-engine && pnpm db:migrate`. Expected: `0042_b2b_carveout` applied.
6. Restart the engine. Check the log for warnings or errors (orphaned old deals logging "not erased yet" is expected noise).
7. Build and publish the web: `SETTLX_BASE=app npm run build`, keeping `app.old`.

- [ ] **Step 3: Run the scripts on the host**

```bash
cd services/deal-engine && npx tsx src/e2e-b2b.ts
cd services/deal-engine && npx tsx src/e2e-loans.ts
```

Expected: `PASS` with 0 FAIL for both. A SKIP needs a stated facility reason (no public chain float, no Delubac operator). Every SKIP is reported to the controller.

- [ ] **Step 4: Record**

Write to the controller's ledger:
- the escrow addresses;
- the SettlX commit deployed;
- the migration applied;
- the two e2e totals (ok / FAIL / SKIP).

Commit nothing on the host.

---

### Task 12: Docs

**Files:**
- Modify: `docs/Technical Architecture.md`, `docs/Escrow-Transactions-Reference.md`, `docs/domain-model.md`, `docs/deal-state-machine.md`, `docs/api-specification.md`, `docs/How-SettlX-Is-Secured.md`, `docs/How-SettlX-Is-Secured.docx`, `docs/Mainnet-Readiness.md`

- [ ] **Step 1: Technical Architecture.md**

Rewrite the back-to-back section's money flow:
1. the trader signs `ApproveRider` at acceptance;
2. the engine sets the rider before funding (`ensureRider`);
3. each release pays the carve-out to the hot wallet and the rest to the trader's sale address;
4. `b2b/supplier-pay.ts` pays the supplier's DUE row by channel at once (and every rails pass), proven by the spent release nonce and `carveOut`;
5. the trader's address is collected like any seller's;
6. `b2b/unrecorded.ts` alarms on an unrecorded release.

Remove every mention of `sale-split.ts`, `released.ts`, held money, `B2B_TRANCHE_DIVERTED` and the chain-ahead guard. Update the hot-wallet reconciliation term (`b2bSupplierDue`).

- [ ] **Step 2: Escrow-Transactions-Reference.md**

Add:
- `setRider` (who sends it, when, the ApproveRider struct, `tableHash`, the checks);
- the release with a carve-out (the two transfers, `CarveOutPaid`, the invariant);
- `riderOf`/`carveOut`;
- the refund's `outstanding = 0`;
- purge erasing the rider;
- rotation refusing the payee;
- the tenth nonce domain (`APPROVE_RIDER_TYPEHASH` `0xcadfd7de...542481`) and `NONCE.rider = 1`;
- gas (`gasForRider`, `GAS_PURGE`).

- [ ] **Step 3: domain-model.md, deal-state-machine.md, api-specification.md**

- domain-model:
  - `deal_links` loses `b2b_held`, `b2b_split_refs` (migration 0042);
  - `b2b_supplier_payouts.collect_ref` is the carve-out reference `carveout:<escrowDealId>:<nonce>`;
  - the rider lives on chain only.
- deal-state-machine: a linked sale's acceptance needs the rider signature; its funding needs the rider on chain; a purchase milestone goes RELEASED to PAID at the release (no collection wait).
- api-specification:
  - `POST /v1/deals/:id/accept` `riderSignature` (409 `B2B_RIDER_SIGNATURE_REQUIRED`);
  - `GET /v1/deals/:id/securex/sign/rider` (seller only, answers `rider`);
  - record-release's checks (no released-to-seller sum) and its audit payload;
  - the bridge map's `b2bSupplierDueInHotWallet`.

- [ ] **Step 4: How-SettlX-Is-Secured.md and its .docx**

In plain words (spec §10, honest statement): in a back-to-back sale the escrow itself pays the supplier's share of each released tranche to SettlX for the supplier, in the same transaction that pays the trader. The trader's key never holds the supplier's money. The supplier still relies on SettlX for the last step, as every account holder does. Update section 5 ("What is live today").

Regenerate the Word copy with the python-docx script recorded in `docs/superpowers/plans/2026-11-24-deal-loans.md` Task 10 Step 8 (copy it to the scratchpad and run `python -I <scratchpad>/md2docx.py docs/How-SettlX-Is-Secured.md docs/How-SettlX-Is-Secured.docx`). Compare its headings, tables and quotes with the previous version. Fallback: `pandoc docs/How-SettlX-Is-Secured.md -o docs/How-SettlX-Is-Secured.docx`.

- [ ] **Step 5: Mainnet-Readiness.md**

- **B6** becomes `Done`: "DealEscrow's rider pays the supplier's share of each released tranche straight to SettlX's collection address in the release itself (spec 2026-11-26); the collection-time split and its divert alarm are removed. A crash between a release and its bookkeeping is alarmed (`B2B_RELEASE_UNRECORDED`) and repaired by the operator's record-release route."
- **D10**: drop the back-to-back released-to-seller cursor and the false-divert-alarm half; keep the loans half.
- **F5**: its note on B6 now reads that the contract-level split is done.
- Add a new open item: "Hot-wallet rotation keeps the old key until every back-to-back rider naming it is settled or refunded (spec 2026-11-26 §10)".

- [ ] **Step 6: Check and commit**

Run: `grep -rn "sale-split\|B2B_TRANCHE_DIVERTED\|b2b_held\|held on the link\|released-to-seller" docs/*.md`
Expected: no hits, outside historical specs and plans under `docs/superpowers/`.

```bash
git add "docs/Technical Architecture.md" docs/Escrow-Transactions-Reference.md docs/domain-model.md docs/deal-state-machine.md docs/api-specification.md docs/How-SettlX-Is-Secured.md docs/How-SettlX-Is-Secured.docx docs/Mainnet-Readiness.md
git commit -m "The docs say the escrow pays a back-to-back supplier's share of each release straight to SettlX for the supplier, the trader's key never holding it, and Mainnet B6 is done"
```

---

## Controller notes

- **Order matters, and both repos move together.**
  - Tasks 1-2 (chain) come before Task 3, which needs the rebuilt `@securex/core`.
  - Task 11 deploys the new escrow and the SettlX head together. SettlX at Task 5+ against the **old** escrow reverts on `riderOf` for a linked sale. That is the safe failure: no back-to-back sale funds. But do not deploy SettlX before the escrow.
- **Task 6 before Task 7 is safe in between.** Once Task 6 lands, the split still runs but finds every DUE row already paid at release. It credits the trader only what is on their address, which is now only the trader's money. Task 7 then deletes it.
- **What the reviewer should press on:**
  - Task 1: the release ordering (nonce spent before `outstanding - carve`; state written before transfers), the "exceeds total" arithmetic with `reservedAfter`, `executeRotation`'s payee check, the purge loop.
  - Task 5: no money moves before `ensureRider`, and a mismatch funds nothing.
  - Task 6: one payment per row under concurrency (row lock and `DUE` re-check; unique `collect_ref` on withdrawals and wire orders).
  - Task 7: no trader payout event left on a sale's own history (D16), and the loan guards (seller credits never repay a loan; `collectRefOwner` / `publicCollectRefsAmong` alarms) still run on the sale's seller path.
- **Deviations the spec already decided** (do not re-litigate):
  - `setRider` in Funded too (D1);
  - the extra `nonce` argument (D2);
  - events without payee or amount (D3);
  - state proof instead of logs (D10);
  - the reference by escrow deal and nonce, not by release tx (D11);
  - the kept withdrawal and return-permit refusals (D15);
  - the audit redirect, which also fixes the pre-existing wire-event leak (D16).
- **Known e2e sensitivity:** the receipt check in Task 10 needs the release transaction hash. If the cosign route's answer does not carry it, read it from the sale milestone's `txHash`, as written.
- The deck is regenerated by the controller separately; it is not in this plan.
