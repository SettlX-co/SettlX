# Reserve Custody Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** No machine that runs SettlX can move the reserves alone: every vault's three owner keys sit with three different holders, every delay is enforced by the chain and is 24 hours, guardians can stop a theft in progress, and the old single-key Treasury is emptied and retired.

**Architecture:** Each vault keeps its 2-of-3 owner set, but the three keys now live in three places: owner 0 is a fresh per-vault key held by the deal-engine (the only one it stores), owner 1 is the **co-signer**, a small service on its own host that signs only moves its own policy allows, and owner 2 is a **cold key** on a named person's hardware wallet. On Sepolia a new `VaultFactory` is the only way to list a vault, and it stamps owners 1 and 2 into every vault it creates, so a stolen deal-engine key cannot list an attacker's address. On Stellar the classic multisig accounts are replaced by a Soroban `reserve-vault` contract and a `vault-registry` contract that enforce the delay, the destination list, one-owner cancel and guardian declarations on chain. Guardians (named people on hardware wallets) can declare an address compromised, which on both chains makes a pending transfer to it un-executable and makes a leaked owner key unable to sign or cancel.

**Tech Stack:** Solidity 0.8.24 + OpenZeppelin 5 + Hardhat (repo `D:\Sermium\private blockchain`); Rust + soroban-sdk 26 (repo `D:\Sermium\SettlX`, `contracts/`); TypeScript, Node 24, ethers 6, `@stellar/stellar-sdk` 16, jest + ts-jest (`D:\Sermium\SettlX`, `services/` and `packages/`).

**Source:** SecureX Security Audit rev 2026-10-28-2, section 8 (findings R-01 to R-05, R-08, R-09) and O-01, O-03, O-04 (custody design decisions taken 2026-10-28: co-signer on its own host, named people on hardware for the third key and guardian role, Soroban vault on Stellar, 24-hour delays).

## Global Constraints

- Two repositories. Every task names its repo in its heading. Paths in a task are relative to that repo.
- SettlX: `pnpm` is **not on PATH**. Every command runs as `corepack pnpm ...`.
- Never add a `Co-Authored-By` trailer to a commit.
- Never `git add -A` or `git add .` — stage the exact paths the task lists.
- Delay floor: **86400 seconds** (24 h) for vault transfers and for listing a new destination, on every network that is not a test network. Test networks (Sepolia 11155111, Hardhat 31337/31338, Stellar testnet) may go shorter **only** when the deployment sets an explicit override; the default everywhere is 86400.
- The deal-engine stores **at most one owner key per vault** (owner index 0). Owner 1 is the co-signer's, owner 2 is the cold key's. Nothing in SettlX may ever hold two owner keys of one vault, except `migrate-custody-v2.ts` (Task 15), which uses the legacy three-key rows one last time and then deletes them.
- Owner order is fixed on both chains: `[server, cosigner, cold]`. Code that reads owners must not reorder them.
- Kinds in both registries: `Vault = 1`, `Payout`/`Hot = 2`.
- The co-signer never talks to the deal-engine's database and never reads its `.env`. It learns facts only from the chains (its own RPC endpoints) and from its own audit log.
- Guardian tooling must not depend on the deal-engine host being healthy or honest: guardians act with their own wallets directly against the contracts (Etherscan / Stellar Lab), never through a SettlX page.
- RWA-Experts is off-limits: do not edit, run or restart anything under it, on the workstation or on the server.
- Do not touch `docs/exports/` in SettlX (untracked, not ours).

---

## File Structure

**`D:\Sermium\private blockchain`**

| File | Change | Responsibility |
| --- | --- | --- |
| `contracts/origin/ReserveVault.sol` | modify | 24 h floor; refuse signatures and cancels from compromised signers |
| `contracts/origin/VaultRegistry.sol` | modify | 24 h floor; `FACTORY_ROLE` with `announceVault` / `removeVault` |
| `contracts/origin/VaultFactory.sol` | create | the only creator of vaults; stamps cosigner and cold owners; retires empty vaults |
| `contracts/origin/DepositEscrow.sol` | modify | `sweep()` refused once a registry is set |
| `contracts/origin/RedemptionPayout.sol` | modify | `park(vault, amount)` by the payer, listed vaults only |
| `scripts/lib/custody-v2.ts` | create | `deployCustodyV2()` — deploys and wires the v2 set, hands admin to the multisig |
| `scripts/deploy-custody-v2.ts` | create | CLI wrapper around `deployCustodyV2()` for a live origin chain |
| `test/origin/ReserveVault.test.ts` | modify | new cases for floor and compromised signers |
| `test/origin/VaultFactory.test.ts` | create | factory and registry v2 |
| `test/origin/CustodyV2Deploy.test.ts` | create | deployment roles end to end |

**`D:\Sermium\SettlX`**

| File | Change | Responsibility |
| --- | --- | --- |
| `contracts/Cargo.toml` | modify | add the two new crates to the workspace |
| `contracts/vault-registry/` | create | Soroban registry: listing, delay, guardians, creators, deploys vaults |
| `contracts/reserve-vault/` | create | Soroban vault: 2-of-3 propose, delay, one-owner cancel, execute |
| `packages/shared/src/cosigner-auth.ts` | create | HMAC request signing shared by deal-engine and co-signer |
| `services/cosigner/` | create | co-signer service: policy, EVM signer, Soroban auth signer, audit log, monitor |
| `services/deal-engine/src/rails/reserves/delay.ts` | create | the one place a vault delay is decided |
| `services/deal-engine/src/rails/reserves/cosigner.ts` | create | client for the co-signer |
| `services/deal-engine/src/rails/reserves/runner.ts` | modify | one server key per vault; move reason passed to driver |
| `services/deal-engine/src/rails/reserves/sepolia-vaults.ts` | rewrite | v2 Sepolia driver (factory, park, co-signer) |
| `services/deal-engine/src/rails/soroban.ts` | create | invoke a Soroban contract with local signers and a remote co-signer |
| `services/deal-engine/src/rails/reserves/stellar-vaults.ts` | rewrite | Soroban vault driver |
| `services/deal-engine/src/rails/reserves/index.ts` | modify | store wiring, new env |
| `services/deal-engine/src/deal.repository.ts` | modify | `addRailVault` stores one key; `railVaultServerSecret` |
| `services/deal-engine/src/rails/reserves/deploy-stellar-custody.ts` | create | deploy the Soroban registry and upload the vault wasm |
| `services/deal-engine/src/rails/reserves/custody-check.ts` | create | read-only acceptance check of every custody invariant |
| `services/deal-engine/src/rails/reserves/migrate-custody-v2.ts` | create | one-off: move every reserve onto v2, retire the Treasury |
| `docs/runbooks/reserve-custody.md` | create | key holders, guardians, co-signer host, incident and cleanup procedures |

---

### Task 1 (private blockchain): ReserveVault — 24-hour floor and compromised signers

**Files:**
- Modify: `contracts/origin/ReserveVault.sol`
- Test: `test/origin/ReserveVault.test.ts`

**Interfaces:**
- Consumes: `VaultRegistry.isCompromised(address)` (exists).
- Produces: `ReserveVault.MIN_DELAY() -> uint64` (86400); errors `SignerCompromised(address)`; constructor and all other signatures unchanged.

- [ ] **Step 1: Write the failing tests**

Append inside the top-level `describe` of `test/origin/ReserveVault.test.ts`:

```ts
  describe("custody v2", () => {
    it("refuses a proposal signed by a key a guardian declared compromised", async () => {
      const salt = ethers.hexlify(ethers.randomBytes(32));
      await registry.declareCompromised(owners[0].address);
      const a = await sign(owners[0], vault, payout.address, 1n, salt);
      const b = await sign(owners[1], vault, payout.address, 1n, salt);
      await expect(vault.propose(payout.address, 1n, salt, a, b))
        .to.be.revertedWithCustomError(vault, "SignerCompromised").withArgs(owners[0].address);
    });

    it("refuses a cancel by a compromised owner, so a leaked key cannot freeze the vault", async () => {
      const salt = ethers.hexlify(ethers.randomBytes(32));
      const a = await sign(owners[1], vault, payout.address, 1n, salt);
      const b = await sign(owners[2], vault, payout.address, 1n, salt);
      await vault.propose(payout.address, 1n, salt, a, b);
      const id = await vault.transferId(payout.address, 1n, salt);
      await registry.declareCompromised(owners[0].address);
      await expect(vault.cancel(id, await signCancel(owners[0], vault, id)))
        .to.be.revertedWithCustomError(vault, "SignerCompromised").withArgs(owners[0].address);
      await time.increase(DAY);
      await expect(vault.execute(id)).to.emit(vault, "Executed");
    });

    it("cannot execute once the destination is declared compromised", async () => {
      const salt = ethers.hexlify(ethers.randomBytes(32));
      const a = await sign(owners[0], vault, payout.address, 1n, salt);
      const b = await sign(owners[1], vault, payout.address, 1n, salt);
      await vault.propose(payout.address, 1n, salt, a, b);
      const id = await vault.transferId(payout.address, 1n, salt);
      await registry.declareCompromised(payout.address);
      await time.increase(DAY);
      await expect(vault.execute(id)).to.be.revertedWithCustomError(vault, "NotADestination");
    });

    it("publishes the 24-hour floor", async () => {
      expect(await vault.MIN_DELAY()).to.equal(BigInt(DAY));
    });
  });
```

`registry.declareCompromised` is called by `admin`, which holds `DEFAULT_ADMIN_ROLE` in the fixture; the registry accepts the admin as a declarer.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx hardhat test test/origin/ReserveVault.test.ts`
Expected: the four new cases FAIL (`SignerCompromised` unknown, `MIN_DELAY` not a function); the existing cases PASS.

- [ ] **Step 3: Implement**

In `contracts/origin/ReserveVault.sol`:

```solidity
interface IVaultRegistry {
    function isDestination(address who) external view returns (bool);
    function isCompromised(address who) external view returns (bool);
}
```

Inside the contract, after the constants:

```solidity
    /// Every chain that is not a test network waits at least a day.
    uint64 public constant MIN_DELAY = 24 hours;
```

Add the error next to the others:

```solidity
    error SignerCompromised(address signer);
```

Constructor floor line becomes:

```solidity
        if (delay_ < MIN_DELAY && !_isTestChain()) revert DelayTooShort(delay_);
```

In `propose`, after the `NotTwoOwners` check:

```solidity
        if (registry.isCompromised(a)) revert SignerCompromised(a);
        if (registry.isCompromised(b)) revert SignerCompromised(b);
```

`cancel` becomes:

```solidity
    /// Stop a pending transfer: ONE owner suffices -- unless a guardian declared that owner's key compromised.
    function cancel(bytes32 id, bytes calldata sig) external {
        if (pending[id].readyAt == 0) revert NotProposed(id);
        address signer = ECDSA.recover(cancelDigest(id), sig);
        if (!_isOwner(signer)) revert NotAnOwner();
        if (registry.isCompromised(signer)) revert SignerCompromised(signer);
        delete pending[id];
        spent[id] = true;
        emit Cancelled(id);
    }
```

Update the contract's header comment: replace "an owner who does not look for a day" sentence with: "A guardian who declares a leaked owner key compromised stops that key from signing or cancelling, so one stolen key can neither move nor freeze the vault." Update `_isTestChain`'s comment: "every other chain keeps the 24-hour floor".

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx hardhat test test/origin/ReserveVault.test.ts`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add contracts/origin/ReserveVault.sol test/origin/ReserveVault.test.ts
git commit -m "Reserve vault: a day at least off test networks, and a key declared compromised can neither sign nor cancel"
```

---

### Task 2 (private blockchain): VaultFactory and registry v2

**Files:**
- Create: `contracts/origin/VaultFactory.sol`
- Modify: `contracts/origin/VaultRegistry.sol`
- Test: `test/origin/VaultFactory.test.ts`

**Interfaces:**
- Consumes: `ReserveVault` constructor `(IERC20 token, IVaultRegistry registry, uint64 delay, address[3] owners)`.
- Produces:
  - `VaultRegistry.FACTORY_ROLE`, `VaultRegistry.MIN_DELAY() -> uint64`, `announceVault(address) onlyRole(FACTORY_ROLE)`, `removeVault(address) onlyRole(FACTORY_ROLE)`.
  - `VaultFactory(IERC20 token, address registry, uint64 delay, address cosigner, address cold, address admin)`; `CREATOR_ROLE`; `create(address owner0) returns (address)`; `retire(address vault)`; `setKeys(address cosigner, address cold)`; views `cosigner()`, `cold()`, `delay()`, `fromFactory(address) -> bool`; event `VaultCreated(address indexed vault, address owner0, address cosigner, address cold, uint64 activeAt)`.

- [ ] **Step 1: Write the failing tests**

Create `test/origin/VaultFactory.test.ts`:

```ts
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

describe("VaultFactory and VaultRegistry v2", () => {
  const DAY = 24 * 3600;
  const Kind = { Vault: 1, Payout: 2 };

  async function setup() {
    const [admin, creator, stranger, cosigner, cold, payout] = await ethers.getSigners();
    const usdc = await (await ethers.getContractFactory("MirrorToken")).deploy("USD Coin", "USDC", 6, admin.address);
    await usdc.grantRole(await usdc.MINTER_ROLE(), admin.address);
    const registry = await (await ethers.getContractFactory("VaultRegistry")).deploy(DAY, admin.address);
    const factory = await (await ethers.getContractFactory("VaultFactory")).deploy(
      await usdc.getAddress(), await registry.getAddress(), DAY, cosigner.address, cold.address, admin.address);
    await registry.grantRole(await registry.FACTORY_ROLE(), await factory.getAddress());
    await factory.grantRole(await factory.CREATOR_ROLE(), creator.address);
    await registry.bootstrap([payout.address], [Kind.Payout]);
    return { admin, creator, stranger, cosigner, cold, payout, usdc, registry, factory };
  }

  async function created(factory: any, creator: any, owner0: string) {
    const tx = await factory.connect(creator).create(owner0);
    const rc = await tx.wait();
    const ev = rc!.logs.map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } })
      .find((e: any) => e?.name === "VaultCreated");
    return ev!.args.vault as string;
  }

  it("creates a vault owned by [owner0, cosigner, cold] and lists it after the delay", async () => {
    const { creator, cosigner, cold, registry, factory } = await setup();
    const owner0 = ethers.Wallet.createRandom().address;
    const v = await created(factory, creator, owner0);
    const vault = await ethers.getContractAt("ReserveVault", v);
    expect([await vault.owner0(), await vault.owner1(), await vault.owner2()]).to.deep.equal([owner0, cosigner.address, cold.address]);
    expect(await factory.fromFactory(v)).to.equal(true);
    expect(await registry.isVault(v)).to.equal(false);
    await time.increase(DAY);
    expect(await registry.isVault(v)).to.equal(true);
  });

  it("does not let a creator list an arbitrary address", async () => {
    const { creator, stranger, registry } = await setup();
    await expect(registry.connect(creator).announceVault(stranger.address))
      .to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount");
    await expect(registry.connect(creator).announce(stranger.address, Kind.Vault))
      .to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount");
  });

  it("only a creator may create, and only the admin may change the stamped keys", async () => {
    const { stranger, creator, factory } = await setup();
    await expect(factory.connect(stranger).create(stranger.address))
      .to.be.revertedWithCustomError(factory, "AccessControlUnauthorizedAccount");
    await expect(factory.connect(creator).setKeys(stranger.address, stranger.address))
      .to.be.revertedWithCustomError(factory, "AccessControlUnauthorizedAccount");
  });

  it("retires a vault only when it is empty, and only one it created", async () => {
    const { creator, usdc, registry, factory, payout } = await setup();
    const v = await created(factory, creator, ethers.Wallet.createRandom().address);
    await usdc.mint(v, 5n);
    await expect(factory.connect(creator).retire(v)).to.be.revertedWithCustomError(factory, "NotEmpty");
    await expect(factory.connect(creator).retire(payout.address)).to.be.revertedWithCustomError(factory, "NotFromFactory");
    const v2 = await created(factory, creator, ethers.Wallet.createRandom().address);
    await factory.connect(creator).retire(v2);
    await time.increase(DAY);
    expect(await registry.isVault(v2)).to.equal(false);
  });

  it("removeVault refuses to remove a payout wallet", async () => {
    const { admin, payout, registry } = await setup();
    await registry.grantRole(await registry.FACTORY_ROLE(), admin.address);
    await expect(registry.removeVault(payout.address)).to.be.revertedWithCustomError(registry, "NotAVault");
  });

  it("refuses a vault delay below the factory's", async () => {
    const { admin, usdc, registry } = await setup();
    const F = await ethers.getContractFactory("VaultFactory");
    await expect(F.deploy(await usdc.getAddress(), await registry.getAddress(), 0, admin.address, admin.address, admin.address))
      .to.be.revertedWithCustomError(F, "ZeroDelay");
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx hardhat test test/origin/VaultFactory.test.ts`
Expected: FAIL — `VaultFactory` artifact not found.

- [ ] **Step 3: Implement the registry changes**

In `contracts/origin/VaultRegistry.sol`, inside the contract:

```solidity
    bytes32 public constant FACTORY_ROLE = keccak256("FACTORY_ROLE");
    uint64 public constant MIN_DELAY = 24 hours;

    error NotAVault(address who);
```

Constructor floor line becomes `if (delay_ < MIN_DELAY && !_isTestChain()) revert DelayTooShort(delay_);`.

Add, below `announce`:

```solidity
    /**
     * List a vault the factory just created. The factory is the only caller:
     * it stamps the co-signer and the cold key into every vault, so whoever
     * holds the creator key can open vaults but never list an address of
     * their own. Same delay as any other addition.
     */
    function announceVault(address who) external onlyRole(FACTORY_ROLE) {
        if (who == address(0)) revert ZeroAddress();
        if (compromised[who]) revert IsCompromised(who);
        if (entries[who].kind != Kind.None) revert AlreadyListed();
        uint64 activeAt = uint64(block.timestamp) + delay;
        entries[who] = Entry(Kind.Vault, activeAt);
        emit Announced(who, Kind.Vault, activeAt);
    }

    /// Take an emptied vault off the list (the factory checks it is empty). Never a payout wallet.
    function removeVault(address who) external onlyRole(FACTORY_ROLE) {
        if (entries[who].kind != Kind.Vault) revert NotAVault(who);
        delete entries[who];
        emit Removed(who);
    }
```

Update the `_isTestChain` comment to "every other chain keeps the 24-hour floor".

- [ ] **Step 4: Create the factory**

Create `contracts/origin/VaultFactory.sol`:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReserveVault, IVaultRegistry} from "./ReserveVault.sol";

interface IVaultRegistryFactorySide {
    function announceVault(address who) external;
    function removeVault(address who) external;
    function delay() external view returns (uint64);
}

/**
 * The only way a vault gets on the registry.
 *
 * Every vault has three owners in a fixed order: [owner0, cosigner, cold].
 * owner0 is a fresh key per vault, chosen by the creator (the SettlX
 * service). cosigner and cold are set here by the admin -- a multisig of
 * named people -- and stamped into every vault, so the creator key alone can
 * neither move a vault's money (it is one owner of three) nor list a wallet
 * of its own (it can only list vaults this contract built).
 */
contract VaultFactory is AccessControl {
    bytes32 public constant CREATOR_ROLE = keccak256("CREATOR_ROLE");

    IERC20 public immutable token;
    address public immutable registry;
    uint64 public immutable delay;
    address public cosigner;
    address public cold;
    mapping(address => bool) public fromFactory;

    event VaultCreated(address indexed vault, address owner0, address cosigner, address cold, uint64 activeAt);
    event VaultRetired(address indexed vault);
    event KeysChanged(address cosigner, address cold);

    error ZeroAddress();
    error ZeroDelay();
    error NotFromFactory(address vault);
    error NotEmpty(address vault, uint256 balance);

    constructor(IERC20 token_, address registry_, uint64 delay_, address cosigner_, address cold_, address admin) {
        if (address(token_) == address(0) || registry_ == address(0) || cosigner_ == address(0)
            || cold_ == address(0) || admin == address(0)) revert ZeroAddress();
        if (delay_ == 0) revert ZeroDelay();
        token = token_;
        registry = registry_;
        delay = delay_;
        cosigner = cosigner_;
        cold = cold_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
    }

    function create(address owner0) external onlyRole(CREATOR_ROLE) returns (address vault) {
        if (owner0 == address(0)) revert ZeroAddress();
        vault = address(new ReserveVault(token, IVaultRegistry(registry), delay, [owner0, cosigner, cold]));
        fromFactory[vault] = true;
        IVaultRegistryFactorySide(registry).announceVault(vault);
        emit VaultCreated(vault, owner0, cosigner, cold,
            uint64(block.timestamp) + IVaultRegistryFactorySide(registry).delay());
    }

    function retire(address vault) external onlyRole(CREATOR_ROLE) {
        if (!fromFactory[vault]) revert NotFromFactory(vault);
        uint256 held = token.balanceOf(vault);
        if (held != 0) revert NotEmpty(vault, held);
        IVaultRegistryFactorySide(registry).removeVault(vault);
        emit VaultRetired(vault);
    }

    /// For vaults created from now on. Existing vaults keep the keys they were born with.
    function setKeys(address cosigner_, address cold_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (cosigner_ == address(0) || cold_ == address(0)) revert ZeroAddress();
        cosigner = cosigner_;
        cold = cold_;
        emit KeysChanged(cosigner_, cold_);
    }
}
```

The factory compiles under the default `cancun` settings (it embeds `ReserveVault`'s creation code); do not add it to the `london` overrides in `hardhat.config.ts`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx hardhat test test/origin/VaultFactory.test.ts test/origin/ReserveVault.test.ts`
Expected: all PASS.

- [ ] **Step 6: Commit**

```bash
git add contracts/origin/VaultFactory.sol contracts/origin/VaultRegistry.sol test/origin/VaultFactory.test.ts
git commit -m "Only the vault factory lists a vault, and every vault it builds is owned by the co-signer and the cold key"
```

---

### Task 3 (private blockchain): escrow sweep lock and payout park

**Files:**
- Modify: `contracts/origin/DepositEscrow.sol`
- Modify: `contracts/origin/RedemptionPayout.sol`
- Test: `test/origin/DepositEscrow.test.ts`, `test/origin/RedemptionPayout.test.ts`

**Interfaces:**
- Produces: `DepositEscrow` error `UseVaults()`; `RedemptionPayout.park(address vault, uint256 amount) onlyRole(PAYER_ROLE)`, event `Parked(address indexed vault, uint256 amount)`, error `NotAVault(address)`; `IPayoutGuard.isVault(address)`.

- [ ] **Step 1: Write the failing tests**

Append to `test/origin/DepositEscrow.test.ts`, inside its top-level `describe`, reusing that file's fixture names (`escrow`, `usdc`, `admin`; check the file's `beforeEach` and adapt variable names if they differ):

```ts
  it("refuses the old sweep to the treasury once a registry is set", async () => {
    const registry = await (await ethers.getContractFactory("VaultRegistry")).deploy(24 * 3600, admin.address);
    await escrow.setRegistry(await registry.getAddress());
    await escrow.grantRole(await escrow.SWEEPER_ROLE(), admin.address);
    await expect(escrow.sweep()).to.be.revertedWithCustomError(escrow, "UseVaults");
  });
```

Append to `test/origin/RedemptionPayout.test.ts`, inside its top-level `describe`, using its fixture names (`payout`, `usdc`, `admin`, and a signer holding `PAYER_ROLE`; adapt to the file):

```ts
  describe("park", () => {
    it("lets the payer move float into a listed vault, and nowhere else", async () => {
      const DAY = 24 * 3600;
      const registry = await (await ethers.getContractFactory("VaultRegistry")).deploy(DAY, admin.address);
      await payout.setGuard(await registry.getAddress());
      const vault = ethers.Wallet.createRandom().address;
      const elsewhere = ethers.Wallet.createRandom().address;
      await registry.bootstrap([vault], [1]);
      await payout.grantRole(await payout.PAYER_ROLE(), admin.address);
      const before = await usdc.balanceOf(await payout.getAddress());
      await expect(payout.park(vault, 1n)).to.emit(payout, "Parked").withArgs(vault, 1n);
      expect(await usdc.balanceOf(vault)).to.equal(1n);
      expect(await usdc.balanceOf(await payout.getAddress())).to.equal(before - 1n);
      await expect(payout.park(elsewhere, 1n)).to.be.revertedWithCustomError(payout, "NotAVault");
    });

    it("refuses to park without a guard", async () => {
      await payout.grantRole(await payout.PAYER_ROLE(), admin.address);
      await expect(payout.park(ethers.Wallet.createRandom().address, 1n))
        .to.be.revertedWithCustomError(payout, "NotAVault");
    });
  });
```

The payout fixture must hold a float for the first case; if the file's fixture does not fund it, add `await usdc.mint(await payout.getAddress(), 10n);` (via whatever minter the fixture uses) at the start of the case.

- [ ] **Step 2: Run to verify they fail**

Run: `npx hardhat test test/origin/DepositEscrow.test.ts test/origin/RedemptionPayout.test.ts`
Expected: the new cases FAIL (`UseVaults` / `park` unknown).

- [ ] **Step 3: Implement**

`DepositEscrow.sol` — add `error UseVaults();` beside the other errors, and make `sweep()` start with:

```solidity
        // Once vaults exist, money only goes to vaults: the treasury path would
        // skip the registry, the 2-of-3 and the delay (audit O-02, R-04).
        if (address(registry) != address(0)) revert UseVaults();
```

`RedemptionPayout.sol` — add `function isVault(address who) external view returns (bool);` to `IPayoutGuard`; add `event Parked(address indexed vault, uint256 amount);` and `error NotAVault(address to);`; add after `drain`:

```solidity
    /**
     * Put float the hot wallet does not need back into a vault. The payer may,
     * because it can only reach a listed vault: the routine half of what
     * `drain` does, without the admin.
     */
    function park(address vault, uint256 amount) external onlyRole(PAYER_ROLE) {
        if (address(guard) == address(0) || !guard.isVault(vault)) revert NotAVault(vault);
        if (amount == 0) revert ZeroAmount();
        token.safeTransfer(vault, amount);
        emit Parked(vault, amount);
    }
```

- [ ] **Step 4: Run to verify they pass, plus the TVM opcode test**

Run: `npx hardhat test test/origin/DepositEscrow.test.ts test/origin/RedemptionPayout.test.ts test/origin/TvmCompatibility.test.ts`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add contracts/origin/DepositEscrow.sol contracts/origin/RedemptionPayout.sol test/origin/DepositEscrow.test.ts test/origin/RedemptionPayout.test.ts
git commit -m "Deposits reach vaults only, and the payer can park spare float in a listed vault without the admin"
```

---

### Task 4 (private blockchain): deploy custody v2

**Files:**
- Create: `scripts/lib/custody-v2.ts`
- Create: `scripts/deploy-custody-v2.ts`
- Test: `test/origin/CustodyV2Deploy.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3 contracts.
- Produces: `deployCustodyV2(deployer: Signer, p: CustodyParams): Promise<CustodyManifest>` where

```ts
export interface CustodyParams {
  token: string; feeVault: string; feeBps: number;
  admin: string;            // the multisig of named people
  cosigner: string; cold: string;
  guardians: string[];      // named people's hardware addresses
  operator: string;         // the deal-engine's hot key: sweeper, payer, creator
  vaultDelay: number;       // seconds; 86400 unless a test chain override
  maxPayout: bigint;
}
export interface CustodyManifest {
  chainId: number; registry: string; factory: string; escrow: string; payout: string;
  vaultDelay: number; admin: string; cosigner: string; cold: string; guardians: string[]; operator: string;
}
```

- [ ] **Step 1: Write the failing test**

Create `test/origin/CustodyV2Deploy.test.ts`:

```ts
import { expect } from "chai";
import { ethers } from "hardhat";
import { deployCustodyV2 } from "../../scripts/lib/custody-v2";

describe("deployCustodyV2", () => {
  it("wires the set and leaves the deployer with no role anywhere", async () => {
    const [deployer, admin, cosigner, cold, g1, g2, operator] = await ethers.getSigners();
    const usdc = await (await ethers.getContractFactory("MirrorToken")).deploy("USD Coin", "USDC", 6, deployer.address);
    const feeVault = await (await ethers.getContractFactory("FeeVault")).deploy(deployer.address);
    const m = await deployCustodyV2(deployer, {
      token: await usdc.getAddress(), feeVault: await feeVault.getAddress(), feeBps: 20,
      admin: admin.address, cosigner: cosigner.address, cold: cold.address,
      guardians: [g1.address, g2.address], operator: operator.address,
      vaultDelay: 24 * 3600, maxPayout: 25_000n * 10n ** 6n,
    });
    const registry = await ethers.getContractAt("VaultRegistry", m.registry);
    const factory = await ethers.getContractAt("VaultFactory", m.factory);
    const escrow = await ethers.getContractAt("DepositEscrow", m.escrow);
    const payout = await ethers.getContractAt("RedemptionPayout", m.payout);
    const ADMIN = ethers.ZeroHash;

    for (const c of [registry, factory, escrow, payout]) {
      expect(await c.hasRole(ADMIN, admin.address)).to.equal(true);
      expect(await c.hasRole(ADMIN, deployer.address)).to.equal(false);
    }
    expect(await escrow.hasRole(await escrow.PAUSER_ROLE(), deployer.address)).to.equal(false);
    expect(await payout.hasRole(await payout.PAUSER_ROLE(), deployer.address)).to.equal(false);
    expect(await registry.hasRole(await registry.FACTORY_ROLE(), m.factory)).to.equal(true);
    expect(await factory.hasRole(await factory.CREATOR_ROLE(), operator.address)).to.equal(true);
    expect(await escrow.hasRole(await escrow.SWEEPER_ROLE(), operator.address)).to.equal(true);
    expect(await payout.hasRole(await payout.PAYER_ROLE(), operator.address)).to.equal(true);
    for (const g of [g1, g2]) {
      expect(await registry.hasRole(await registry.GUARDIAN_ROLE(), g.address)).to.equal(true);
      expect(await escrow.hasRole(await escrow.PAUSER_ROLE(), g.address)).to.equal(true);
      expect(await payout.hasRole(await payout.PAUSER_ROLE(), g.address)).to.equal(true);
    }
    expect(await payout.guard()).to.equal(m.registry);
    expect(await escrow.registry()).to.equal(m.registry);
    expect(await registry.isDestination(m.payout)).to.equal(true);
    expect(await registry.delay()).to.equal(24n * 3600n);
    expect([await factory.cosigner(), await factory.cold()]).to.deep.equal([cosigner.address, cold.address]);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `npx hardhat test test/origin/CustodyV2Deploy.test.ts`
Expected: FAIL — cannot find module `../../scripts/lib/custody-v2`.

- [ ] **Step 3: Implement the library**

Create `scripts/lib/custody-v2.ts`:

```ts
import { ethers } from "hardhat";
import type { Signer } from "ethers";

export interface CustodyParams {
  token: string; feeVault: string; feeBps: number;
  admin: string; cosigner: string; cold: string;
  guardians: string[]; operator: string;
  vaultDelay: number; maxPayout: bigint;
}
export interface CustodyManifest {
  chainId: number; registry: string; factory: string; escrow: string; payout: string;
  vaultDelay: number; admin: string; cosigner: string; cold: string; guardians: string[]; operator: string;
}

/**
 * Deploy the v2 custody set and hand it over. The deployer is admin only for
 * the length of this function: it ends holding no role on anything.
 */
export async function deployCustodyV2(deployer: Signer, p: CustodyParams): Promise<CustodyManifest> {
  if (p.guardians.length < 2) throw new Error("at least two guardians");
  const me = await deployer.getAddress();
  const wait = async (tx: Promise<any>) => (await tx).wait();
  const at = async (c: any) => c.getAddress();

  const registry = await (await ethers.getContractFactory("VaultRegistry", deployer)).deploy(p.vaultDelay, me);
  const factory = await (await ethers.getContractFactory("VaultFactory", deployer))
    .deploy(p.token, await at(registry), p.vaultDelay, p.cosigner, p.cold, me);
  const payout = await (await ethers.getContractFactory("RedemptionPayout", deployer))
    .deploy(p.token, p.feeVault, p.feeBps, p.maxPayout, me);
  // The escrow's treasury argument is unused once the registry is set (sweep() refuses);
  // the payout contract is named so that nothing could ever be swept to a stranger.
  const escrow = await (await ethers.getContractFactory("DepositEscrow", deployer))
    .deploy(p.token, await at(payout), p.feeVault, p.feeBps, me);

  await wait(registry.grantRole(await registry.FACTORY_ROLE(), await at(factory)));
  await wait(escrow.setRegistry(await at(registry)));
  await wait(payout.setGuard(await at(registry)));
  await wait(registry.bootstrap([await at(payout)], [2]));

  await wait(factory.grantRole(await factory.CREATOR_ROLE(), p.operator));
  await wait(escrow.grantRole(await escrow.SWEEPER_ROLE(), p.operator));
  await wait(payout.grantRole(await payout.PAYER_ROLE(), p.operator));
  for (const g of p.guardians) {
    await wait(registry.grantRole(await registry.GUARDIAN_ROLE(), g));
    await wait(escrow.grantRole(await escrow.PAUSER_ROLE(), g));
    await wait(payout.grantRole(await payout.PAUSER_ROLE(), g));
  }

  const ADMIN = ethers.ZeroHash;
  for (const c of [registry, factory, escrow, payout]) {
    await wait(c.grantRole(ADMIN, p.admin));
  }
  await wait(escrow.renounceRole(await escrow.PAUSER_ROLE(), me));
  await wait(payout.renounceRole(await payout.PAUSER_ROLE(), me));
  for (const c of [registry, factory, escrow, payout]) {
    await wait(c.renounceRole(ADMIN, me));
  }

  return {
    chainId: Number((await deployer.provider!.getNetwork()).chainId),
    registry: await at(registry), factory: await at(factory), escrow: await at(escrow), payout: await at(payout),
    vaultDelay: p.vaultDelay, admin: p.admin, cosigner: p.cosigner, cold: p.cold, guardians: p.guardians, operator: p.operator,
  };
}
```

If `RedemptionPayout`'s constructor grants roles beyond `DEFAULT_ADMIN_ROLE` and `PAUSER_ROLE` to `admin` (check lines 115–140), renounce those for `me` too and extend the test's deployer assertions to match.

- [ ] **Step 4: Implement the CLI**

Create `scripts/deploy-custody-v2.ts`:

```ts
import { readFileSync, writeFileSync } from "node:fs";
import { ethers, network } from "hardhat";
import { deployCustodyV2 } from "./lib/custody-v2";

/**
 * Deploy custody v2 on a live origin chain.
 *
 *   DEPLOYER_KEY_FILE=... CUSTODY_ADMIN=0xSafe COSIGNER=0x.. COLD=0x.. GUARDIANS=0x..,0x..
 *   OPERATOR=0x.. TOKEN=0x.. FEE_VAULT=0x.. MAX_PAYOUT=25000 [VAULT_DELAY_SECS=86400]
 *   npx hardhat run scripts/deploy-custody-v2.ts --network <origin>
 *
 * Writes custody-<chainId>.json. The deployer key holds nothing afterwards.
 */
async function main() {
  const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
  const key = readFileSync(need("DEPLOYER_KEY_FILE"), "utf8").trim();
  const deployer = new ethers.Wallet(key, ethers.provider);
  const delay = Number(process.env.VAULT_DELAY_SECS ?? 86400);
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const testChain = [11155111, 31337, 31338].includes(chainId);
  if (delay < 86400 && !testChain) throw new Error(`delay ${delay}s is below 24 h on chain ${chainId}`);
  const m = await deployCustodyV2(deployer, {
    token: need("TOKEN"), feeVault: need("FEE_VAULT"), feeBps: Number(process.env.FEE_BPS ?? 20),
    admin: need("CUSTODY_ADMIN"), cosigner: need("COSIGNER"), cold: need("COLD"),
    guardians: need("GUARDIANS").split(",").map((s) => s.trim()), operator: need("OPERATOR"),
    vaultDelay: delay, maxPayout: ethers.parseUnits(need("MAX_PAYOUT"), 6),
  });
  const out = `custody-${chainId}.json`;
  writeFileSync(out, JSON.stringify({ network: network.name, ...m, deployedAt: new Date().toISOString() }, null, 2));
  console.log(`wrote ${out}`);
  console.log(JSON.stringify(m, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
```

Add `custody-*.json` to `.gitignore` next to `origin-*.json`.

- [ ] **Step 5: Run to verify it passes**

Run: `npx hardhat test test/origin/CustodyV2Deploy.test.ts`
Expected: PASS.

- [ ] **Step 6: Copy the vault and factory artifacts to SettlX**

Run: `npx hardhat compile`, then copy ABI-only JSON (`{abi}`) for `VaultFactory`, `VaultRegistry`, `RedemptionPayout`, `ReserveVault` from `artifacts/contracts/origin/*.sol/*.json` into `D:\Sermium\SettlX\services\deal-engine\src\rails\reserves\abi\` as `VaultFactory.json`, `VaultRegistry.json`, `RedemptionPayout.json`, `ReserveVault.json`. Use this one-liner from the private blockchain repo:

```bash
for c in VaultFactory VaultRegistry RedemptionPayout ReserveVault; do node -e "const a=require('./artifacts/contracts/origin/$c.sol/$c.json');require('fs').writeFileSync('D:/Sermium/SettlX/services/deal-engine/src/rails/reserves/abi/$c.json',JSON.stringify({abi:a.abi}))"; done
```

(`mkdir -p` the `abi` folder first.) These are committed in SettlX in Task 11.

- [ ] **Step 7: Commit**

```bash
git add scripts/lib/custody-v2.ts scripts/deploy-custody-v2.ts test/origin/CustodyV2Deploy.test.ts .gitignore
git commit -m "Deploy custody v2: factory-listed vaults, guarded payout, sweeps to vaults only, admin handed to the multisig"
```

---

### Task 5 (SettlX): Soroban vault-registry contract

**Files:**
- Modify: `contracts/Cargo.toml` (workspace members)
- Create: `contracts/vault-registry/Cargo.toml`, `contracts/vault-registry/src/lib.rs`, `contracts/vault-registry/src/test.rs`

**Interfaces:**
- Consumes: the reserve-vault wasm (Task 6) — `create_vault` deploys it by hash. The test imports the built vault wasm, so **build Task 6's crate before running this task's tests** (Step 2 shows the order). Implement Task 6 first if executing strictly in order; the two are listed registry-first only because the vault calls the registry's interface.
- Produces (all `pub fn` on `VaultRegistry`):
  - `__constructor(env, admin: Address, delay: u64, vault_wasm: BytesN<32>, token: Address, cosigner: Address, cold: Address, hot: Address)`
  - `create_vault(env, creator: Address, owner0: Address, salt: BytesN<32>) -> Address`
  - `retire_vault(env, creator: Address, vault: Address)`
  - `announce(env, who: Address, kind: u32)` (admin), `remove(env, who: Address)` (admin)
  - `add_creator(env, who: Address)`, `add_guardian(env, who: Address)`, `remove_guardian(env, who: Address)`, `set_keys(env, cosigner: Address, cold: Address)` (admin)
  - `declare_compromised(env, by: Address, who: Address)` (guardian or admin)
  - views `is_vault(who) -> bool`, `is_destination(who) -> bool`, `is_compromised(who) -> bool`, `is_guardian(who) -> bool`, `admin() -> Address`, `delay() -> u64`, `keys() -> (Address, Address)`, `from_registry(who) -> bool`, `kind_of(who) -> u32`
  - constants: `KIND_VAULT = 1`, `KIND_HOT = 2`, `MIN_DELAY = 86_400`.

- [ ] **Step 1: Scaffold the crate**

`contracts/Cargo.toml` members becomes `members = ["escrow", "reserve-vault", "vault-registry"]`.

`contracts/vault-registry/Cargo.toml`:

```toml
[package]
name = "vault-registry"
version = "0.1.0"
edition = "2021"
publish = false

[lib]
crate-type = ["cdylib"]
doctest = false

[dependencies]
soroban-sdk = "26.0.0"

[dev-dependencies]
soroban-sdk = { version = "26.0.0", features = ["testutils"] }
```

- [ ] **Step 2: Write the failing tests**

`contracts/vault-registry/src/test.rs`:

```rust
#![cfg(test)]
use super::*;
use soroban_sdk::{testutils::{Address as _, Ledger}, token, Address, Bytes, BytesN, Env};

mod vault {
    soroban_sdk::contractimport!(file = "../target/wasm32v1-none/release/reserve_vault.wasm");
}

const DAY: u64 = 86_400;

struct T { env: Env, reg: VaultRegistryClient<'static>, token: Address, hot: Address, cosigner: Address, cold: Address, creator: Address, admin: Address }

fn testnet(env: &Env) {
    let h = env.crypto().sha256(&Bytes::from_slice(env, TESTNET_PASSPHRASE.as_bytes()));
    env.ledger().set_network_id(h.to_array());
}

fn setup(delay: u64) -> T {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let hot = Address::generate(&env);
    let cosigner = Address::generate(&env);
    let cold = Address::generate(&env);
    let creator = Address::generate(&env);
    let wasm = env.deployer().upload_contract_wasm(vault::WASM);
    let id = env.register(VaultRegistry, (admin.clone(), delay, wasm, sac.address(), cosigner.clone(), cold.clone(), hot.clone()));
    let reg = VaultRegistryClient::new(&env, &id);
    reg.add_creator(&creator);
    T { env, reg, token: sac.address(), hot, cosigner, cold, creator, admin }
}

#[test]
fn hot_wallet_is_listed_at_once_and_a_new_vault_waits_the_delay() {
    let t = setup(DAY);
    assert!(t.reg.is_destination(&t.hot));
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &BytesN::from_array(&t.env, &[1; 32]));
    assert!(!t.reg.is_vault(&v));
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.reg.is_vault(&v));
    assert!(t.reg.from_registry(&v));
}

#[test]
fn a_created_vault_is_owned_by_owner0_cosigner_cold() {
    let t = setup(DAY);
    let owner0 = Address::generate(&t.env);
    let v = t.reg.create_vault(&t.creator, &owner0, &BytesN::from_array(&t.env, &[2; 32]));
    let owners = vault::Client::new(&t.env, &v).owners();
    assert_eq!(owners, soroban_sdk::vec![&t.env, owner0, t.cosigner.clone(), t.cold.clone()]);
}

#[test]
#[should_panic(expected = "not a creator")]
fn only_a_creator_may_create() {
    let t = setup(DAY);
    let stranger = Address::generate(&t.env);
    t.reg.create_vault(&stranger, &stranger, &BytesN::from_array(&t.env, &[3; 32]));
}

#[test]
#[should_panic(expected = "delay below one day")]
fn refuses_a_short_delay_off_testnet() {
    setup(60);
}

#[test]
fn testnet_may_run_a_short_delay() {
    let env = Env::default();
    testnet(&env);
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let wasm = env.deployer().upload_contract_wasm(vault::WASM);
    env.register(VaultRegistry, (admin.clone(), 60u64, wasm, sac.address(), Address::generate(&env), Address::generate(&env), Address::generate(&env)));
}

#[test]
fn a_guardian_declaration_is_final_and_unlists() {
    let t = setup(DAY);
    let g = Address::generate(&t.env);
    t.reg.add_guardian(&g);
    t.reg.declare_compromised(&g, &t.hot);
    assert!(t.reg.is_compromised(&t.hot));
    assert!(!t.reg.is_destination(&t.hot));
}

#[test]
#[should_panic(expected = "not a guardian")]
fn a_stranger_cannot_declare() {
    let t = setup(DAY);
    let s = Address::generate(&t.env);
    t.reg.declare_compromised(&s, &t.hot);
}

#[test]
#[should_panic(expected = "vault not empty")]
fn retire_refuses_a_vault_with_money() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &BytesN::from_array(&t.env, &[4; 32]));
    token::StellarAssetClient::new(&t.env, &t.token).mint(&v, &5);
    t.reg.retire_vault(&t.creator, &v);
}

#[test]
fn retire_unlists_an_empty_vault() {
    let t = setup(DAY);
    let v = t.reg.create_vault(&t.creator, &Address::generate(&t.env), &BytesN::from_array(&t.env, &[5; 32]));
    t.reg.retire_vault(&t.creator, &v);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(!t.reg.is_vault(&v));
    let _ = &t.admin;
}
```

Build the vault first, then run:

```bash
cd contracts
cargo build -p reserve-vault --target wasm32v1-none --release
cargo test -p vault-registry
```

Expected: FAIL — `VaultRegistry` not defined (crate has no `lib.rs` yet).

- [ ] **Step 3: Implement**

`contracts/vault-registry/src/lib.rs`:

```rust
#![no_std]
use soroban_sdk::{contract, contractimpl, contracttype, symbol_short, token, Address, Bytes, BytesN, Env, IntoVal, Vec};

pub const KIND_VAULT: u32 = 1;
pub const KIND_HOT: u32 = 2;
pub const MIN_DELAY: u64 = 86_400;
pub const TESTNET_PASSPHRASE: &str = "Test SDF Network ; September 2015";

const LEDGERS_PER_DAY: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * LEDGERS_PER_DAY;
const TTL_EXTEND_TO: u32 = 120 * LEDGERS_PER_DAY;

#[derive(Clone)]
#[contracttype]
pub struct Config {
    pub admin: Address,
    pub delay: u64,
    pub vault_wasm: BytesN<32>,
    pub token: Address,
    pub cosigner: Address,
    pub cold: Address,
}

#[derive(Clone)]
#[contracttype]
pub struct Entry {
    pub kind: u32,
    pub active_at: u64,
}

#[derive(Clone)]
#[contracttype]
pub enum Key {
    Config,
    Entry(Address),
    Compromised(Address),
    Guardian(Address),
    Creator(Address),
    FromRegistry(Address),
}

/// Where reserves on Stellar may go, and the only way a vault is born.
/// Same rules as the EVM VaultRegistry + VaultFactory: additions wait the
/// delay, removals are immediate, a guardian declaration is final, and every
/// vault is owned by [owner0, cosigner, cold] with the last two set here.
#[contract]
pub struct VaultRegistry;

fn config(env: &Env) -> Config {
    env.storage().instance().get(&Key::Config).unwrap()
}

fn bump(env: &Env, k: &Key) {
    env.storage().persistent().extend_ttl(k, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn on_testnet(env: &Env) -> bool {
    let h = env.crypto().sha256(&Bytes::from_slice(env, TESTNET_PASSPHRASE.as_bytes()));
    env.ledger().network_id() == h.to_bytes()
}

fn entry(env: &Env, who: &Address) -> Option<Entry> {
    env.storage().persistent().get(&Key::Entry(who.clone()))
}

fn flag(env: &Env, k: Key) -> bool {
    env.storage().persistent().get::<Key, bool>(&k).unwrap_or(false)
}

fn set_flag(env: &Env, k: Key) {
    env.storage().persistent().set(&k, &true);
    bump(env, &k);
}

fn list(env: &Env, who: &Address, kind: u32, active_at: u64) {
    if flag(env, Key::Compromised(who.clone())) { panic!("address is compromised"); }
    if entry(env, who).is_some() { panic!("already listed"); }
    let k = Key::Entry(who.clone());
    env.storage().persistent().set(&k, &Entry { kind, active_at });
    bump(env, &k);
    env.events().publish((symbol_short!("announced"), who.clone()), (kind, active_at));
}

#[contractimpl]
impl VaultRegistry {
    pub fn __constructor(env: Env, admin: Address, delay: u64, vault_wasm: BytesN<32>, token: Address, cosigner: Address, cold: Address, hot: Address) {
        if delay < MIN_DELAY && !on_testnet(&env) { panic!("delay below one day"); }
        env.storage().instance().set(&Key::Config, &Config { admin, delay, vault_wasm, token, cosigner, cold });
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        // The hot wallet is the deployment's first destination, live at once.
        list(&env, &hot, KIND_HOT, env.ledger().timestamp());
    }

    pub fn create_vault(env: Env, creator: Address, owner0: Address, salt: BytesN<32>) -> Address {
        creator.require_auth();
        if !flag(&env, Key::Creator(creator.clone())) { panic!("not a creator"); }
        let c = config(&env);
        let owners: Vec<Address> = soroban_sdk::vec![&env, owner0, c.cosigner.clone(), c.cold.clone()];
        let vault = env.deployer().with_current_contract(salt)
            .deploy_v2(c.vault_wasm.clone(), (c.token.clone(), env.current_contract_address(), c.delay, owners));
        set_flag(&env, Key::FromRegistry(vault.clone()));
        list(&env, &vault, KIND_VAULT, env.ledger().timestamp() + c.delay);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        vault
    }

    pub fn retire_vault(env: Env, creator: Address, vault: Address) {
        creator.require_auth();
        if !flag(&env, Key::Creator(creator.clone())) { panic!("not a creator"); }
        if !flag(&env, Key::FromRegistry(vault.clone())) { panic!("not from this registry"); }
        let held = token::Client::new(&env, &config(&env).token).balance(&vault);
        if held != 0 { panic!("vault not empty"); }
        env.storage().persistent().remove(&Key::Entry(vault.clone()));
        env.events().publish((symbol_short!("removed"), vault), ());
    }

    pub fn announce(env: Env, who: Address, kind: u32) {
        config(&env).admin.require_auth();
        if kind != KIND_VAULT && kind != KIND_HOT { panic!("unknown kind"); }
        let c = config(&env);
        list(&env, &who, kind, env.ledger().timestamp() + c.delay);
    }

    pub fn remove(env: Env, who: Address) {
        config(&env).admin.require_auth();
        env.storage().persistent().remove(&Key::Entry(who.clone()));
        env.events().publish((symbol_short!("removed"), who), ());
    }

    pub fn add_creator(env: Env, who: Address) { config(&env).admin.require_auth(); set_flag(&env, Key::Creator(who)); }
    pub fn add_guardian(env: Env, who: Address) { config(&env).admin.require_auth(); set_flag(&env, Key::Guardian(who)); }
    pub fn remove_guardian(env: Env, who: Address) {
        config(&env).admin.require_auth();
        env.storage().persistent().remove(&Key::Guardian(who));
    }

    /// For vaults created from now on.
    pub fn set_keys(env: Env, cosigner: Address, cold: Address) {
        let mut c = config(&env);
        c.admin.require_auth();
        c.cosigner = cosigner;
        c.cold = cold;
        env.storage().instance().set(&Key::Config, &c);
    }

    pub fn declare_compromised(env: Env, by: Address, who: Address) {
        by.require_auth();
        if !flag(&env, Key::Guardian(by.clone())) && by != config(&env).admin { panic!("not a guardian"); }
        set_flag(&env, Key::Compromised(who.clone()));
        env.storage().persistent().remove(&Key::Entry(who.clone()));
        env.events().publish((symbol_short!("compromis"), who), by);
    }

    pub fn is_vault(env: Env, who: Address) -> bool {
        matches!(entry(&env, &who), Some(e) if e.kind == KIND_VAULT && e.active_at <= env.ledger().timestamp())
    }

    pub fn is_destination(env: Env, who: Address) -> bool {
        matches!(entry(&env, &who), Some(e) if e.active_at <= env.ledger().timestamp())
    }

    pub fn is_compromised(env: Env, who: Address) -> bool { flag(&env, Key::Compromised(who)) }
    pub fn is_guardian(env: Env, who: Address) -> bool { flag(&env, Key::Guardian(who)) }
    pub fn admin(env: Env) -> Address { config(&env).admin }
    pub fn from_registry(env: Env, who: Address) -> bool { flag(&env, Key::FromRegistry(who)) }
    pub fn delay(env: Env) -> u64 { config(&env).delay }
    pub fn keys(env: Env) -> (Address, Address) { let c = config(&env); (c.cosigner, c.cold) }
    pub fn kind_of(env: Env, who: Address) -> u32 { entry(&env, &who).map(|e| e.kind).unwrap_or(0) }
}

mod test;
```

`IntoVal` is imported for `deploy_v2`'s constructor tuple; remove it if the compiler reports it unused.

- [ ] **Step 4: Run to verify it passes**

```bash
cd contracts
cargo build -p reserve-vault --target wasm32v1-none --release
cargo test -p vault-registry
```

Expected: 9 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add contracts/Cargo.toml contracts/Cargo.lock contracts/vault-registry/Cargo.toml contracts/vault-registry/src/lib.rs contracts/vault-registry/src/test.rs
git commit -m "Stellar vault registry: listings wait a day, guardians declare for good, and only the registry builds a vault"
```

---

### Task 6 (SettlX): Soroban reserve-vault contract

**Files:**
- Create: `contracts/reserve-vault/Cargo.toml`, `contracts/reserve-vault/src/lib.rs`, `contracts/reserve-vault/src/test.rs`

**Interfaces:**
- Consumes: registry methods `is_destination(who) -> bool`, `is_compromised(who) -> bool` (Task 5).
- Produces (`pub fn` on `ReserveVault`):
  - `__constructor(env, token: Address, registry: Address, delay: u64, owners: Vec<Address>)`
  - `transfer_id(env, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32>`
  - `propose(env, a: Address, b: Address, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32>`
  - `execute(env, id: BytesN<32>)`
  - `cancel(env, owner: Address, id: BytesN<32>)`
  - views `owners() -> Vec<Address>`, `delay() -> u64`, `pending(id) -> Option<Pending>`, `spent(id) -> bool`, `registry() -> Address`, `token() -> Address`
  - `Pending { to: Address, amount: i128, ready_at: u64 }`.

- [ ] **Step 1: Scaffold**

`contracts/reserve-vault/Cargo.toml` — identical to Task 5's with `name = "reserve-vault"`.

- [ ] **Step 2: Write the failing tests**

`contracts/reserve-vault/src/test.rs`:

```rust
#![cfg(test)]
use super::*;
use soroban_sdk::{contract, contractimpl, testutils::{Address as _, Ledger}, token, Address, BytesN, Env, Map};

/// A registry stand-in: lists and declares on demand.
#[contract]
pub struct FakeRegistry;
#[contractimpl]
impl FakeRegistry {
    pub fn list(env: Env, who: Address) { let mut m: Map<Address, bool> = env.storage().instance().get(&0u32).unwrap_or(Map::new(&env)); m.set(who, true); env.storage().instance().set(&0u32, &m); }
    pub fn declare(env: Env, who: Address) { let mut m: Map<Address, bool> = env.storage().instance().get(&1u32).unwrap_or(Map::new(&env)); m.set(who.clone(), true); env.storage().instance().set(&1u32, &m);
        let mut l: Map<Address, bool> = env.storage().instance().get(&0u32).unwrap_or(Map::new(&env)); l.remove(who); env.storage().instance().set(&0u32, &l); }
    pub fn is_destination(env: Env, who: Address) -> bool { env.storage().instance().get::<u32, Map<Address, bool>>(&0u32).map(|m| m.contains_key(who)).unwrap_or(false) }
    pub fn is_compromised(env: Env, who: Address) -> bool { env.storage().instance().get::<u32, Map<Address, bool>>(&1u32).map(|m| m.contains_key(who)).unwrap_or(false) }
}

const DAY: u64 = 86_400;

struct T { env: Env, v: ReserveVaultClient<'static>, reg: FakeRegistryClient<'static>, tok: token::Client<'static>, o: [Address; 3], hot: Address }

fn setup() -> T {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let reg_id = env.register(FakeRegistry, ());
    let reg = FakeRegistryClient::new(&env, &reg_id);
    let o = [Address::generate(&env), Address::generate(&env), Address::generate(&env)];
    let owners = soroban_sdk::vec![&env, o[0].clone(), o[1].clone(), o[2].clone()];
    let id = env.register(ReserveVault, (sac.address(), reg_id.clone(), DAY, owners));
    let v = ReserveVaultClient::new(&env, &id);
    token::StellarAssetClient::new(&env, &sac.address()).mint(&id, &1_000);
    let hot = Address::generate(&env);
    reg.list(&hot);
    T { tok: token::Client::new(&env, &sac.address()), env, v, reg, o, hot }
}

fn salt(env: &Env, n: u8) -> BytesN<32> { BytesN::from_array(env, &[n; 32]) }

#[test]
fn two_owners_propose_and_it_runs_after_the_delay() {
    let t = setup();
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &400, &salt(&t.env, 1));
    assert!(t.v.try_execute(&id).is_err());
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    t.v.execute(&id);
    assert_eq!(t.tok.balance(&t.hot), 400);
    assert!(t.v.spent(&id));
}

#[test]
#[should_panic(expected = "two distinct owners")]
fn one_owner_twice_is_not_two() {
    let t = setup();
    t.v.propose(&t.o[0], &t.o[0], &t.hot, &1, &salt(&t.env, 2));
}

#[test]
#[should_panic(expected = "not a destination")]
fn cannot_propose_to_an_unlisted_address() {
    let t = setup();
    let stranger = Address::generate(&t.env);
    t.v.propose(&t.o[0], &t.o[1], &stranger, &1, &salt(&t.env, 3));
}

#[test]
fn one_owner_cancels() {
    let t = setup();
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &salt(&t.env, 4));
    t.v.cancel(&t.o[2], &id);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id).is_err());
}

#[test]
#[should_panic(expected = "signer compromised")]
fn a_declared_key_cannot_cancel() {
    let t = setup();
    let id = t.v.propose(&t.o[1], &t.o[2], &t.hot, &1, &salt(&t.env, 5));
    t.reg.declare(&t.o[0]);
    t.v.cancel(&t.o[0], &id);
}

#[test]
#[should_panic(expected = "signer compromised")]
fn a_declared_key_cannot_propose() {
    let t = setup();
    t.reg.declare(&t.o[0]);
    t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &salt(&t.env, 6));
}

#[test]
fn a_declared_destination_cannot_be_paid_even_if_already_proposed() {
    let t = setup();
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &1, &salt(&t.env, 7));
    t.reg.declare(&t.hot);
    t.env.ledger().with_mut(|l| l.timestamp += DAY);
    assert!(t.v.try_execute(&id).is_err());
}

#[test]
fn the_id_is_what_transfer_id_says() {
    let t = setup();
    let s = salt(&t.env, 8);
    let id = t.v.propose(&t.o[0], &t.o[1], &t.hot, &9, &s);
    assert_eq!(id, t.v.transfer_id(&t.hot, &9, &s));
}

#[test]
fn requires_both_signers_auth() {
    let t = setup();
    t.v.propose(&t.o[0], &t.o[2], &t.hot, &1, &salt(&t.env, 9));
    let auths = t.env.auths();
    let who: soroban_sdk::Vec<Address> = soroban_sdk::Vec::from_iter(&t.env, auths.iter().map(|(a, _)| a.clone()));
    assert!(who.contains(&t.o[0]) && who.contains(&t.o[2]));
}
```

Run: `cd contracts && cargo test -p reserve-vault`
Expected: FAIL — `ReserveVault` not defined.

- [ ] **Step 3: Implement**

`contracts/reserve-vault/src/lib.rs`:

```rust
#![no_std]
use soroban_sdk::{contract, contractclient, contractimpl, contracttype, symbol_short, token, xdr::ToXdr, Address, Bytes, BytesN, Env, Vec};

const LEDGERS_PER_DAY: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * LEDGERS_PER_DAY;
const TTL_EXTEND_TO: u32 = 120 * LEDGERS_PER_DAY;

#[contractclient(name = "RegistryClient")]
pub trait Registry {
    fn is_destination(env: Env, who: Address) -> bool;
    fn is_compromised(env: Env, who: Address) -> bool;
}

#[derive(Clone)]
#[contracttype]
pub struct Pending {
    pub to: Address,
    pub amount: i128,
    pub ready_at: u64,
}

#[derive(Clone)]
#[contracttype]
pub enum Key {
    Token,
    Registry,
    Delay,
    Owners,
    Pending(BytesN<32>),
    Spent(BytesN<32>),
}

/// One of several Stellar wallets the reserves are spread over. Two of three
/// owners start a transfer; it waits `delay` -- enforced here, not by the
/// caller -- and any one owner not declared compromised can cancel it. It can
/// only ever pay an address the registry lists, checked again at execution.
#[contract]
pub struct ReserveVault;

fn get<V: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, k: Key) -> V {
    env.storage().instance().get(&k).unwrap()
}

fn registry(env: &Env) -> RegistryClient<'_> {
    RegistryClient::new(env, &get::<Address>(env, Key::Registry))
}

fn owners(env: &Env) -> Vec<Address> { get(env, Key::Owners) }

fn is_owner(env: &Env, who: &Address) -> bool { owners(env).contains(who) }

fn not_compromised(env: &Env, who: &Address) {
    if registry(env).is_compromised(who) { panic!("signer compromised"); }
}

#[contractimpl]
impl ReserveVault {
    pub fn __constructor(env: Env, token: Address, registry: Address, delay: u64, owners: Vec<Address>) {
        if owners.len() != 3 { panic!("three owners"); }
        let (a, b, c) = (owners.get_unchecked(0), owners.get_unchecked(1), owners.get_unchecked(2));
        if a == b || a == c || b == c { panic!("owners must differ"); }
        if delay == 0 { panic!("zero delay"); }
        let s = env.storage().instance();
        s.set(&Key::Token, &token);
        s.set(&Key::Registry, &registry);
        s.set(&Key::Delay, &delay);
        s.set(&Key::Owners, &owners);
        s.extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn transfer_id(env: Env, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32> {
        let mut b = Bytes::new(&env);
        b.append(&to.to_xdr(&env));
        b.extend_from_array(&amount.to_be_bytes());
        b.extend_from_array(&salt.to_array());
        env.crypto().sha256(&b).to_bytes()
    }

    pub fn propose(env: Env, a: Address, b: Address, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32> {
        if a == b || !is_owner(&env, &a) || !is_owner(&env, &b) { panic!("two distinct owners"); }
        a.require_auth();
        b.require_auth();
        not_compromised(&env, &a);
        not_compromised(&env, &b);
        if amount <= 0 { panic!("zero amount"); }
        if !registry(&env).is_destination(&to) { panic!("not a destination"); }
        let id = Self::transfer_id(env.clone(), to.clone(), amount, salt);
        let pk = Key::Pending(id.clone());
        if env.storage().persistent().has(&pk) || env.storage().persistent().has(&Key::Spent(id.clone())) { panic!("already used"); }
        let ready_at = env.ledger().timestamp() + get::<u64>(&env, Key::Delay);
        env.storage().persistent().set(&pk, &Pending { to: to.clone(), amount, ready_at });
        env.storage().persistent().extend_ttl(&pk, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish((symbol_short!("proposed"), id.clone()), (to, amount, ready_at));
        id
    }

    pub fn execute(env: Env, id: BytesN<32>) {
        let pk = Key::Pending(id.clone());
        let p: Pending = env.storage().persistent().get(&pk).unwrap_or_else(|| panic!("not proposed"));
        if env.ledger().timestamp() < p.ready_at { panic!("not ready"); }
        if !registry(&env).is_destination(&p.to) { panic!("not a destination"); }
        env.storage().persistent().remove(&pk);
        let sk = Key::Spent(id.clone());
        env.storage().persistent().set(&sk, &true);
        env.storage().persistent().extend_ttl(&sk, TTL_THRESHOLD, TTL_EXTEND_TO);
        token::Client::new(&env, &get::<Address>(&env, Key::Token)).transfer(&env.current_contract_address(), &p.to, &p.amount);
        env.events().publish((symbol_short!("executed"), id), (p.to, p.amount));
    }

    pub fn cancel(env: Env, owner: Address, id: BytesN<32>) {
        if !is_owner(&env, &owner) { panic!("not an owner"); }
        owner.require_auth();
        not_compromised(&env, &owner);
        let pk = Key::Pending(id.clone());
        if !env.storage().persistent().has(&pk) { panic!("not proposed"); }
        env.storage().persistent().remove(&pk);
        let sk = Key::Spent(id.clone());
        env.storage().persistent().set(&sk, &true);
        env.storage().persistent().extend_ttl(&sk, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish((symbol_short!("cancelled"), id), owner);
    }

    pub fn owners(env: Env) -> Vec<Address> { owners(&env) }
    pub fn delay(env: Env) -> u64 { get(&env, Key::Delay) }
    pub fn registry(env: Env) -> Address { get(&env, Key::Registry) }
    pub fn token(env: Env) -> Address { get(&env, Key::Token) }
    pub fn pending(env: Env, id: BytesN<32>) -> Option<Pending> { env.storage().persistent().get(&Key::Pending(id)) }
    pub fn spent(env: Env, id: BytesN<32>) -> bool { env.storage().persistent().has(&Key::Spent(id)) }
}

mod test;
```

- [ ] **Step 4: Run to verify it passes, then build the wasm**

```bash
cd contracts
cargo test -p reserve-vault
cargo build -p reserve-vault -p vault-registry --target wasm32v1-none --release
cargo test -p vault-registry
```

Expected: 9 vault tests PASS; the registry's 9 tests PASS against the freshly built vault wasm.

- [ ] **Step 5: Commit**

```bash
git add contracts/reserve-vault/Cargo.toml contracts/reserve-vault/src/lib.rs contracts/reserve-vault/src/test.rs contracts/Cargo.lock
git commit -m "Stellar reserve vault: the delay, the destination list and one-owner cancel are enforced by the contract"
```

---

### Task 6b (private blockchain): stamped keys only the multisig declares, and a stranded vault can rescue into another vault

> Amendment of 2026-10-28, after the Task 5 review. A single guardian could declare the shared co-signer and cold keys compromised; every vault would then have one usable owner, and declarations are permanent, so all reserves would be frozen for good. Decision (2026-10-28): **only the admin multisig may declare a stamped key (co-signer or cold); guardians still declare destinations and server keys alone. A vault left with fewer than two healthy owners lets any one healthy owner move its balance, after the vault's delay, into another listed registry vault — nowhere else.**

**Files:**
- Modify: `contracts/origin/VaultRegistry.sol`, `contracts/origin/VaultFactory.sol`, `contracts/origin/ReserveVault.sol`, `scripts/lib/custody-v2.ts`
- Test: `test/origin/ReserveVault.test.ts`, `test/origin/VaultFactory.test.ts`, `test/origin/CustodyV2Deploy.test.ts` (and any existing fixture that creates factory vaults)

**Interfaces:**
- Consumes: Tasks 1–4.
- Produces:
  - `VaultRegistry.protectedKey(address) -> bool` (public mapping); `VaultRegistry.protect(address who)` — callable by `DEFAULT_ADMIN_ROLE` or `FACTORY_ROLE`; reverts `ZeroAddress` on zero; idempotent; never unset; emits `KeyProtected(address indexed who)`.
  - `VaultRegistry.declareCompromised(who)`: when `protectedKey[who]`, only `DEFAULT_ADMIN_ROLE` may call (revert `AccessControlUnauthorizedAccount(msg.sender, DEFAULT_ADMIN_ROLE)`); otherwise unchanged (guardian or admin).
  - `VaultFactory.setKeys(cosigner, cold)` calls `registry.protect(cosigner)` and `registry.protect(cold)`. `VaultFactory.create(owner0)` reverts `KeysNotProtected()` unless `registry.protectedKey(cosigner)` and `registry.protectedKey(cold)` — a deployment that forgot to protect fails closed.
  - `deployCustodyV2()` calls `registry.protect(cosigner)` and `registry.protect(cold)` while the deployer is still admin (before renouncing). The test asserts both are protected.
  - `ReserveVault`:
    - `IVaultRegistry` gains `isVault(address) -> bool`.
    - `RESCUE_TYPEHASH = keccak256("Rescue(address to,uint256 amount,bytes32 salt)")`; `rescueDigest(to, amount, salt) -> bytes32` (EIP-712, same domain).
    - `healthyOwners() -> uint8`: owners not declared compromised.
    - `proposeRescue(address to, uint256 amount, bytes32 salt, bytes sig) -> bytes32 id`: recovers the signer of `rescueDigest`; reverts `NotAnOwner` if not an owner, `SignerCompromised(signer)` if declared, `NotStranded()` if `healthyOwners() >= 2`, `NotAVault(to)` unless `registry.isVault(to) && to != address(this)`; same amount and id rules as `propose` (id = `transferId(to, amount, salt)`, `AlreadyUsed` if pending or spent); pending with `readyAt = now + delay`; emits `Proposed(id, to, amount, readyAt)` and `RescueProposed(id, signer)`.
    - `execute` and `cancel` unchanged (execute re-checks `isDestination(to)`, which a listed vault satisfies).
  - Update the registry's header comment: guardians declare destinations and server keys; the multisig declares stamped keys; a stranded vault rescues into another vault.

**Tests (must exist):**
- a guardian cannot declare a protected key; the admin can;
- `setKeys` protects the new keys; old keys stay protected;
- `create` reverts `KeysNotProtected` on a factory whose keys were never protected;
- after the admin declares the co-signer and a guardian declares a vault's owner0, a two-signature `propose` fails, and the cold owner's `proposeRescue` to another listed vault executes after the delay and moves the funds;
- `proposeRescue` reverts `NotStranded` while two owners are healthy, `NotAVault` for a payout-kind destination, for an unlisted address and for the vault itself, `SignerCompromised` for a declared signer, `NotAnOwner` for a stranger, and the delay is enforced;
- `deployCustodyV2` leaves cosigner and cold protected.

After the contracts compile, re-run Task 4 Step 6 (copy ABI-only JSON for `VaultFactory`, `VaultRegistry`, `RedemptionPayout`, `ReserveVault` into `D:\Sermium\SettlX\services\deal-engine\src\rails\reserves\abi\`); those files stay uncommitted until Task 11.

Commit message: `A single guardian can no longer freeze the reserves: only the multisig declares the co-signer or cold key, and a vault left with one healthy owner can rescue into another vault after the delay`

---

### Task 6c (SettlX): the same on Stellar

**Files:**
- Modify: `contracts/vault-registry/src/lib.rs`, `contracts/vault-registry/src/test.rs`, `contracts/reserve-vault/src/lib.rs`, `contracts/reserve-vault/src/test.rs`

**Interfaces:**
- Registry:
  - `Key::Protected(Address)` flag. The constructor protects `cosigner` and `cold`; `set_keys` protects the new pair (never unprotects old ones).
  - `declare_compromised(by, who)`: when `who` is protected, `by` must be the admin (panic `"only the admin declares a stamped key"`); otherwise unchanged (guardian or admin).
  - view `is_protected(who) -> bool`.
- Vault:
  - the registry client gains `is_vault(who) -> bool`.
  - `healthy_owners() -> u32` (view).
  - `rescue(env, owner: Address, to: Address, amount: i128, salt: BytesN<32>) -> BytesN<32>`: `owner.require_auth()`; owner must be an owner (`"not an owner"`) and not compromised (`"signer compromised"`); `healthy_owners() < 2` (`"not stranded"`); `registry.is_vault(to)` and `to != current_contract_address()` (`"not a vault"`); `amount > 0`; id = `transfer_id(to, amount, salt)`, not pending or spent; pending with `ready_at = now + delay`; extend TTLs like `propose`; publish the same event `propose` publishes plus `("rescue", id)` with the owner as data.
  - `execute` and `cancel` unchanged.

**Tests (must exist):** the Stellar equivalents of Task 6b's list — guardian refused on a protected key and admin allowed; `set_keys` protects the new pair; end to end in the registry crate with the real vault wasm: admin declares the cosigner, a guardian declares a vault's owner0, the cold owner rescues into another registry vault, `execute` after the delay moves the funds; `rescue` refused while two owners are healthy, to a non-vault, to itself, by a compromised or non-owner signer, and before the delay.

Build both release wasms after the tests pass (`cargo build -p reserve-vault --target wasm32v1-none --release`, same for `vault-registry`).

Commit message: `On Stellar too, only the admin declares a stamped key, and a vault left with one healthy owner can rescue into another vault after the delay`

**Downstream (later tasks must honour):** the co-signer monitor (Task 9) alerts on `RescueProposed` / `rescue` and on `KeyProtected`; the custody check (Task 14) asserts cosigner and cold are protected on both registries; the runbook (Task 16) documents who declares what and the rescue procedure.

**Added during review of 6b/6c (2026-10-28, user-approved "multisig fallback"):**
- A declared key can never be stamped: `setKeys`/`set_keys` and `create`/`create_vault` refuse a declared cosigner, cold or owner0 (EVM `KeyCompromised(address)`, Stellar `"key is compromised"`).
- A rescue target must be a live vault this factory/registry built (EVM `registry.factoryBuilt(to)`, set only by `announceVault`; Stellar `is_vault`, which already implies registry-built), not the vault itself, and must itself have at least two healthy owners (EVM `TargetNotHealthy(to)`, Stellar `"target vault not healthy"`). Rescues are flagged (EVM `isRescue[id]`, Stellar `Key::Rescue(id)`), and `execute` re-checks the target's listing and health for them.
- Multisig fallback: a vault with **zero** healthy owners lets the registry admin propose a rescue (EVM `adminRescue(to, amount, salt)`, gated on the registry's `DEFAULT_ADMIN_ROLE`, `NotAdmin()`; Stellar `admin_rescue(to, amount, salt)` with the registry admin's `require_auth`) under exactly the same target, id and delay rules. No cancel path: guardians stop a bad rescue by declaring its target.
- The co-signer monitor (Task 9) also alerts on admin rescues (same `RescueProposed` / `rescue` events, with the admin as signer).

---

### Task 6d (both repos): the multisig's fallback rescue needs a long-standing guardian, and guardians leave only after the delay

> Amendment of 2026-10-28, after the 6c re-review. With the 6b/6c fallback, the admin multisig alone could move reserves: declare every owner of a vault, rotate in keys it controls, build a vault, admin-rescue into it — and remove the guardians first so no one could veto by declaring the target. Decision (2026-10-28): **an admin rescue also needs the authorisation of one guardian who has held the role for at least the registry delay and is not declared; removing a guardian takes effect only after the registry delay.**

#### 6d-EVM (private blockchain)

**Files:** `contracts/origin/VaultRegistry.sol`, `contracts/origin/ReserveVault.sol`, tests in `test/origin/` (VaultFactory/registry tests, ReserveVault tests, CustodyV2Deploy if affected). Re-copy the four ABI JSONs into SettlX `services/deal-engine/src/rails/reserves/abi/` (uncommitted).

**VaultRegistry:**
- `mapping(address => uint64) public guardianSince` — set to `block.timestamp` when `GUARDIAN_ROLE` is newly granted (override `_grantRole`; only when the role was not already held), cleared when it is revoked.
- `mapping(address => uint64) public guardianRemovalAt`.
- `revokeRole(GUARDIAN_ROLE, who)` reverts `GuardianRemovalIsDelayed()` — every other role revokes as before. `renounceRole` by the guardian itself stays immediate (its own choice).
- `scheduleGuardianRemoval(address who)` — `DEFAULT_ADMIN_ROLE`; requires `who` to hold `GUARDIAN_ROLE`; sets `guardianRemovalAt[who] = now + delay`; emits `GuardianRemovalScheduled(who, at)`.
- `removeGuardian(address who)` — anyone; requires `guardianRemovalAt[who] != 0 && now >= guardianRemovalAt[who]` else `GuardianRemovalNotDue()`; revokes the role (internal `_revokeRole`), clears both mappings.
- A guardian whose removal is scheduled keeps every guardian power until it is removed.
- `isSeniorGuardian(address who) -> bool`: holds `GUARDIAN_ROLE`, `guardianSince[who] != 0`, `guardianSince[who] + delay <= now`, and not `compromised[who]`.

**ReserveVault:**
- `ADMIN_RESCUE_TYPEHASH = keccak256("AdminRescue(address to,uint256 amount,bytes32 salt)")`; `adminRescueDigest(to, amount, salt)` (EIP-712, same domain, so it is bound to this vault).
- `adminRescue(address to, uint256 amount, bytes32 salt, bytes guardianSig)`: everything it checks today, plus: recover the guardian from `adminRescueDigest`; revert `NotASeniorGuardian(recovered)` unless `registry.isSeniorGuardian(recovered)`. `RescueProposed(id, msg.sender)` stays; add `AdminRescueCosigned(id, guardian)`.
- The vault's registry interface gains `isSeniorGuardian(address)`.

**Tests (must exist):** a fresh guardian cannot co-sign until the delay has passed; a senior guardian can; a declared senior guardian cannot; a transfer or rescue signature is not a valid admin-rescue co-signature; the admin rescue without a valid co-signature reverts; `revokeRole(GUARDIAN_ROLE, …)` reverts; a scheduled guardian keeps declaring until removal is due; `removeGuardian` before due reverts and after due works; a removed and re-granted guardian starts its seniority again; `renounceRole` by a guardian is immediate; the full end-to-end admin rescue (from 6b) still passes with a senior guardian's co-signature.

Commit message: `The multisig's fallback rescue needs a guardian who has held the role for a full delay, and a guardian leaves only after the delay`

#### 6d-Stellar (SettlX)

**Files:** `contracts/vault-registry/src/lib.rs`, `src/test.rs`; `contracts/reserve-vault/src/lib.rs`, `src/test.rs`. Rebuild the vault wasm before the registry tests; build both release wasms at the end.

**Registry:**
- Guardian storage records when it became a guardian: `Key::Guardian(addr)` holds the ledger timestamp `since: u64` (instead of a bare flag). `is_guardian` is unchanged in meaning.
- `remove_guardian(who)` (admin) no longer removes: it sets `Key::GuardianRemoval(who) = now + delay` and publishes `grd_rm` with the due time. The guardian keeps all powers until removed.
- `finalize_guardian_removal(who)` — anyone; panics `"removal not due"` unless scheduled and due; removes `Guardian(who)` and `GuardianRemoval(who)`; publishes `grd_out`.
- `add_guardian(who)` on an existing guardian does not reset `since`; after removal, adding again starts a new `since`.
- view `is_senior_guardian(who) -> bool`: is a guardian, `since + delay <= now`, and not compromised.

**Vault:**
- `admin_rescue(env, guardian: Address, to: Address, amount: i128, salt: BytesN<32>)`: today's checks, plus `guardian.require_auth()` and `registry.is_senior_guardian(guardian)` (panic `"not a senior guardian"`). Registry client gains `is_senior_guardian`. The rescue event data stays the admin; add an event `("cosigned", id)` with the guardian.

**Tests (must exist):** the Stellar equivalents of the EVM list — fresh guardian refused until the delay, senior guardian accepted, declared guardian refused, missing guardian auth refused, `remove_guardian` schedules and the guardian keeps declaring, `finalize_guardian_removal` before due panics and after due removes, re-adding restarts seniority, end-to-end admin rescue in the registry crate with the real wasm.

Commit message: `On Stellar too, the admin's fallback rescue needs a guardian of a full delay's standing, and a guardian leaves only after the delay`

**Downstream:** Task 9's monitor also alerts on `GuardianRemovalScheduled` / `grd_rm`, `grd_out` and `AdminRescueCosigned` / `cosigned`. Task 16's runbook documents that guardian removal takes a full delay and that the fallback needs a senior guardian's co-signature.

---

### Task 7 (SettlX): shared co-signer request auth

**Files:**
- Create: `packages/shared/src/cosigner-auth.ts`
- Test: `packages/shared/src/cosigner-auth.test.ts`
- Modify: `packages/shared/src/index.ts` (export)

**Interfaces:**
- Produces:

```ts
export interface SignedHeaders { 'x-cosigner-ts': string; 'x-cosigner-nonce': string; 'x-cosigner-sig': string }
export function signRequest(key: Buffer, method: string, path: string, body: string, now?: number): SignedHeaders;
export function verifyRequest(key: Buffer, method: string, path: string, body: string,
  headers: Record<string, string | string[] | undefined>, seen: Set<string>, now?: number): void; // throws CosignerAuthError
export class CosignerAuthError extends Error {}
export const MAX_SKEW_MS = 60_000;
```

- [ ] **Step 1: Write the failing test**

`packages/shared/src/cosigner-auth.test.ts`:

```ts
import { randomBytes } from 'node:crypto';
import { signRequest, verifyRequest, CosignerAuthError } from './cosigner-auth';

const key = randomBytes(32);
const body = JSON.stringify({ a: 1 });

test('a signed request verifies once', () => {
  const seen = new Set<string>();
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, seen, 1_000_500)).not.toThrow();
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, seen, 1_000_600)).toThrow(CosignerAuthError);
});

test('a changed body, path, method or key fails', () => {
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body + ' ', h, new Set(), 1_000_000)).toThrow(CosignerAuthError);
  expect(() => verifyRequest(key, 'POST', '/v1/y', body, h, new Set(), 1_000_000)).toThrow(CosignerAuthError);
  expect(() => verifyRequest(key, 'GET', '/v1/x', body, h, new Set(), 1_000_000)).toThrow(CosignerAuthError);
  expect(() => verifyRequest(randomBytes(32), 'POST', '/v1/x', body, h, new Set(), 1_000_000)).toThrow(CosignerAuthError);
});

test('a stale or future request fails', () => {
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, new Set(), 1_000_000 + 61_000)).toThrow(CosignerAuthError);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, new Set(), 1_000_000 - 61_000)).toThrow(CosignerAuthError);
});
```

Run: `corepack pnpm --filter @settlx/shared exec jest src/cosigner-auth.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 2: Implement**

`packages/shared/src/cosigner-auth.ts`:

```ts
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * How the deal-engine proves a request to the co-signer came from it, and
 * that nobody replayed or edited it on the way. The co-signer's own policy
 * is what limits the damage of a stolen key; this only stops strangers.
 */
export const MAX_SKEW_MS = 60_000;

export class CosignerAuthError extends Error {}

export interface SignedHeaders { 'x-cosigner-ts': string; 'x-cosigner-nonce': string; 'x-cosigner-sig': string }

function mac(key: Buffer, ts: string, nonce: string, method: string, path: string, body: string): string {
  const digest = createHash('sha256').update(body).digest('hex');
  return createHmac('sha256', key).update(`${ts}.${nonce}.${method.toUpperCase()}.${path}.${digest}`).digest('hex');
}

export function signRequest(key: Buffer, method: string, path: string, body: string, now = Date.now()): SignedHeaders {
  const ts = String(now);
  const nonce = randomBytes(16).toString('hex');
  return { 'x-cosigner-ts': ts, 'x-cosigner-nonce': nonce, 'x-cosigner-sig': mac(key, ts, nonce, method, path, body) };
}

export function verifyRequest(
  key: Buffer, method: string, path: string, body: string,
  headers: Record<string, string | string[] | undefined>, seen: Set<string>, now = Date.now(),
): void {
  const one = (k: string) => { const v = headers[k]; return Array.isArray(v) ? v[0] : v; };
  const ts = one('x-cosigner-ts'); const nonce = one('x-cosigner-nonce'); const sig = one('x-cosigner-sig');
  if (!ts || !nonce || !sig) throw new CosignerAuthError('unsigned');
  if (Math.abs(now - Number(ts)) > MAX_SKEW_MS) throw new CosignerAuthError('stale');
  const want = Buffer.from(mac(key, ts, nonce, method, path, body), 'hex');
  const got = Buffer.from(sig, 'hex');
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new CosignerAuthError('bad signature');
  if (seen.has(nonce)) throw new CosignerAuthError('replayed');
  seen.add(nonce);
}
```

Add `export * from './cosigner-auth';` to `packages/shared/src/index.ts`.

- [ ] **Step 3: Run to verify it passes**

Run: `corepack pnpm --filter @settlx/shared exec jest src/cosigner-auth.test.ts`
Expected: 3 PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/shared/src/cosigner-auth.ts packages/shared/src/cosigner-auth.test.ts packages/shared/src/index.ts
git commit -m "Signed, single-use requests from the deal-engine to the co-signer"
```

---

### Task 8 (SettlX): co-signer policy

**Files:**
- Create: `services/cosigner/package.json`, `services/cosigner/tsconfig.json`, `services/cosigner/jest.config.js`
- Create: `services/cosigner/src/policy.ts`
- Test: `services/cosigner/src/policy.test.ts`

**Interfaces:**
- Produces:

```ts
export type Reason = 'REFILL' | 'ROTATION' | 'SPREAD';
export interface MoveRequest { network: string; vault: string; to: string; amount: bigint; reason: Reason }
export interface ChainFacts {
  vaultFromRegistry: boolean;   // built by the factory / registry
  vaultListed: boolean;         // registry says it is a vault (ACTIVE or ROTATING; still listed)
  iAmOwner: boolean;            // this co-signer's key is owner 1 of the vault
  destinationKind: 'vault' | 'hot' | 'none';
  destinationCompromised: boolean;
  hotBalance: bigint;           // payout float / Stellar hot wallet now
}
export interface Limits { perMove: bigint; per24h: bigint; hotCeiling: bigint }
export interface Decision { ok: boolean; reason?: string }
export function decide(req: MoveRequest, facts: ChainFacts, limits: Limits, signedLast24h: bigint): Decision;
```

- [ ] **Step 1: Scaffold the package**

`services/cosigner/package.json`:

```json
{
  "name": "@settlx/cosigner",
  "version": "0.0.0",
  "private": true,
  "scripts": {
    "start": "tsx src/main.ts",
    "test": "jest",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@settlx/shared": "workspace:*",
    "@stellar/stellar-sdk": "16.0.1",
    "ethers": "^6.17.0"
  },
  "devDependencies": {
    "@types/jest": "^29.0.0",
    "@types/node": "^24.0.0",
    "jest": "^29.0.0",
    "ts-jest": "^29.0.0",
    "tsx": "^4.0.0",
    "typescript": "^5.9.3"
  }
}
```

`services/cosigner/tsconfig.json`:

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "outDir": "dist", "rootDir": "src", "noEmit": true },
  "include": ["src"]
}
```

`services/cosigner/jest.config.js`:

```js
module.exports = { preset: 'ts-jest', testEnvironment: 'node', roots: ['<rootDir>/src'] };
```

Run: `corepack pnpm install` (from the SettlX root).

- [ ] **Step 2: Write the failing test**

`services/cosigner/src/policy.test.ts`:

```ts
import { decide, type ChainFacts, type Limits, type MoveRequest } from './policy';

const U = 10n ** 6n;
const limits: Limits = { perMove: 500_000n * U, per24h: 1_000_000n * U, hotCeiling: 500_000n * U };
const facts = (p: Partial<ChainFacts> = {}): ChainFacts => ({
  vaultFromRegistry: true, vaultListed: true, iAmOwner: true,
  destinationKind: 'hot', destinationCompromised: false, hotBalance: 10_000n * U, ...p,
});
const req = (p: Partial<MoveRequest> = {}): MoveRequest => ({
  network: 'ethereum-sepolia', vault: '0xv', to: '0xhot', amount: 50_000n * U, reason: 'REFILL', ...p,
});

test('a refill to the hot wallet within limits is signed', () => {
  expect(decide(req(), facts(), limits, 0n)).toEqual({ ok: true });
});

test.each([
  ['vault not built by the registry', facts({ vaultFromRegistry: false }), req()],
  ['vault not listed', facts({ vaultListed: false }), req()],
  ['not an owner of this vault', facts({ iAmOwner: false }), req()],
  ['destination not listed', facts({ destinationKind: 'none' }), req()],
  ['destination compromised', facts({ destinationCompromised: true }), req()],
  ['refill must go to the hot wallet', facts({ destinationKind: 'vault' }), req()],
  ['rotation must go to a vault', facts({ destinationKind: 'hot' }), req({ reason: 'ROTATION' })],
  ['above the per-move limit', facts(), req({ amount: 500_001n * U })],
  ['refill would overfill the hot wallet', facts({ hotBalance: 490_000n * U }), req({ amount: 20_000n * U })],
  ['zero amount', facts(), req({ amount: 0n })],
])('refuses: %s', (_name, f, r) => {
  expect(decide(r, f, limits, 0n).ok).toBe(false);
});

test('refuses once the rolling 24 h total would be exceeded', () => {
  expect(decide(req(), facts(), limits, 960_000n * U).ok).toBe(false);
  expect(decide(req({ reason: 'ROTATION' }), facts({ destinationKind: 'vault' }), limits, 960_000n * U).ok).toBe(true);
});
```

Rotation and spread moves between vaults keep money inside the registry's vault set, so they are exempt from the 24 h total (a monthly rotation moves the whole reserve); they are still bounded per move.

Run: `corepack pnpm --filter @settlx/cosigner exec jest src/policy.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

`services/cosigner/src/policy.ts`:

```ts
/**
 * What the co-signer will put its key to. Pure: every fact comes from the
 * chain (read by the caller from the co-signer's own RPC) and from its own
 * audit log -- never from the deal-engine, which is exactly what a compromise
 * would be speaking through.
 *
 * The rules, in order of what they stop:
 *   - only vaults the registry built, still listed, that this key co-owns;
 *   - only to a listed, undeclared destination of the right kind for the
 *     reason (a refill goes to the hot wallet, a rotation to a vault);
 *   - never more than `perMove` at once;
 *   - refills: never past `hotCeiling` in the hot wallet, and never more than
 *     `per24h` in a rolling day -- the one way money leaves the vault set.
 */
export type Reason = 'REFILL' | 'ROTATION' | 'SPREAD';
export interface MoveRequest { network: string; vault: string; to: string; amount: bigint; reason: Reason }
export interface ChainFacts {
  vaultFromRegistry: boolean;
  vaultListed: boolean;
  iAmOwner: boolean;
  destinationKind: 'vault' | 'hot' | 'none';
  destinationCompromised: boolean;
  hotBalance: bigint;
}
export interface Limits { perMove: bigint; per24h: bigint; hotCeiling: bigint }
export interface Decision { ok: boolean; reason?: string }

const no = (reason: string): Decision => ({ ok: false, reason });

export function decide(req: MoveRequest, facts: ChainFacts, limits: Limits, signedLast24h: bigint): Decision {
  if (req.amount <= 0n) return no('zero amount');
  if (!facts.vaultFromRegistry) return no('vault not built by the registry');
  if (!facts.vaultListed) return no('vault not listed');
  if (!facts.iAmOwner) return no('not an owner of this vault');
  if (facts.destinationKind === 'none') return no('destination not listed');
  if (facts.destinationCompromised) return no('destination compromised');
  if (req.amount > limits.perMove) return no('above the per-move limit');
  if (req.reason === 'REFILL') {
    if (facts.destinationKind !== 'hot') return no('refill must go to the hot wallet');
    if (facts.hotBalance + req.amount > limits.hotCeiling) return no('refill would overfill the hot wallet');
    if (signedLast24h + req.amount > limits.per24h) return no('24 h refill limit reached');
  } else if (facts.destinationKind !== 'vault') {
    return no('rotation must go to a vault');
  }
  return { ok: true };
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `corepack pnpm --filter @settlx/cosigner exec jest src/policy.test.ts`
Expected: 12 PASS.

- [ ] **Step 5: Commit**

```bash
git add services/cosigner/package.json services/cosigner/tsconfig.json services/cosigner/jest.config.js services/cosigner/src/policy.ts services/cosigner/src/policy.test.ts pnpm-lock.yaml
git commit -m "Co-signer policy: only registry vaults it co-owns, only to listed wallets, refills capped per move and per day"
```

---

### Task 9 (SettlX): co-signer signers, audit log, server and monitor

**Files:**
- Create: `services/cosigner/src/audit.ts`, `services/cosigner/src/evm.ts`, `services/cosigner/src/stellar.ts`, `services/cosigner/src/server.ts`, `services/cosigner/src/monitor.ts`, `services/cosigner/src/config.ts`, `services/cosigner/src/main.ts`
- Test: `services/cosigner/src/audit.test.ts`, `services/cosigner/src/evm.test.ts`, `services/cosigner/src/stellar.test.ts`, `services/cosigner/src/server.test.ts`

**Interfaces:**
- Consumes: `decide` (Task 8), `verifyRequest`, `signRequest` (Task 7).
- Produces:
  - `AuditLog` — `open(path)`, `append(rec: AuditRecord): string` (returns the record hash), `signedSince(network, sinceMs): bigint` (REFILL amounts only), `proposalsSigned(network): Set<string>` (transfer ids). Hash-chained JSON lines; `open` throws `AuditBroken` if any line's `prev` does not match.
  - `evmTransferTypedData(chainId: bigint, vault: string, to: string, amount: bigint, salt: string)` → `{domain, types, value}`; `evmTransferId(to, amount, salt): string` (keccak of abi.encode, as the contract).
  - `readEvmFacts(provider, registry, factory, vault, to, payout, myAddress): Promise<ChainFacts>`.
  - `parseProposeEntry(entryXdr: string): { vault: string; a: string; b: string; to: string; amount: bigint; salt: string; credential: string; nested: number }`.
  - `readStellarFacts(rpc, registryId, vault, to, hot, myAddress, readBalance): Promise<ChainFacts>`.
  - HTTP (all POST, HMAC-signed, JSON with string amounts):
    - `/v1/sepolia/transfer-signature` `{vault, to, amount, salt, reason}` → `{signature, address}`
    - `/v1/stellar/authorize` `{entry, validUntilLedger, reason}` → `{entry}` (signed entry XDR)
    - `GET /v1/keys` (unsigned) → `{evm, stellar}` public keys.

- [ ] **Step 1: Write the failing tests**

`services/cosigner/src/audit.test.ts`:

```ts
import { mkdtempSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog, AuditBroken } from './audit';

const path = () => join(mkdtempSync(join(tmpdir(), 'cosig-')), 'audit.jsonl');

test('records chain and survive a reopen', () => {
  const p = path();
  const a = AuditLog.open(p);
  a.append({ at: 1, network: 'n', kind: 'evm', reason: 'REFILL', vault: 'v', to: 't', amount: '5', id: 'i1', decision: 'signed' });
  a.append({ at: 2, network: 'n', kind: 'evm', reason: 'ROTATION', vault: 'v', to: 't', amount: '7', id: 'i2', decision: 'signed' });
  const b = AuditLog.open(p);
  expect(b.signedSince('n', 0)).toBe(5n);
  expect([...b.proposalsSigned('n')]).toEqual(['i1', 'i2']);
});

test('a tampered line is refused at open', () => {
  const p = path();
  const a = AuditLog.open(p);
  a.append({ at: 1, network: 'n', kind: 'evm', reason: 'REFILL', vault: 'v', to: 't', amount: '5', id: 'i1', decision: 'signed' });
  writeFileSync(p, readFileSync(p, 'utf8').replace('"5"', '"1"'));
  expect(() => AuditLog.open(p)).toThrow(AuditBroken);
});

test('refused requests are logged but do not count', () => {
  const a = AuditLog.open(path());
  a.append({ at: 1, network: 'n', kind: 'evm', reason: 'REFILL', vault: 'v', to: 't', amount: '9', id: 'i', decision: 'refused: x' });
  expect(a.signedSince('n', 0)).toBe(0n);
  void appendFileSync;
});
```

`services/cosigner/src/evm.test.ts`:

```ts
import { ethers } from 'ethers';
import { evmTransferTypedData, evmTransferId } from './evm';

test('the typed data is what ReserveVault verifies', async () => {
  const w = ethers.Wallet.createRandom();
  const vault = ethers.Wallet.createRandom().address;
  const to = ethers.Wallet.createRandom().address;
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const { domain, types, value } = evmTransferTypedData(11155111n, vault, to, 5n, salt);
  expect(domain).toEqual({ name: 'SettlX reserve vault', version: '1', chainId: 11155111n, verifyingContract: vault });
  const sig = await w.signTypedData(domain, types, value);
  expect(ethers.verifyTypedData(domain, types, value, sig)).toBe(w.address);
});

test('the transfer id matches the contract', () => {
  const to = '0x0000000000000000000000000000000000000001';
  const salt = '0x' + '11'.repeat(32);
  const want = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'bytes32'], [to, 5n, salt]));
  expect(evmTransferId(to, 5n, salt)).toBe(want);
});
```

`services/cosigner/src/stellar.test.ts`:

```ts
import { Address, Keypair, nativeToScVal, xdr, StrKey } from '@stellar/stellar-sdk';
import { parseProposeEntry } from './stellar';

function entry(fn: string, credential: string, nested = 0) {
  const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
  const a = Keypair.random().publicKey();
  const to = Keypair.random().publicKey();
  const args = [
    new Address(a).toScVal(), new Address(credential).toScVal(), new Address(to).toScVal(),
    nativeToScVal(5n, { type: 'i128' }), nativeToScVal(Buffer.alloc(32, 1)),
  ];
  const inv = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(vault).toScAddress(), functionName: fn, args })),
    subInvocations: Array.from({ length: nested }, () => new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(vault).toScAddress(), functionName: 'x', args: [] })),
      subInvocations: [] })),
  });
  const cred = xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
    address: new Address(credential).toScAddress(), nonce: xdr.Int64.fromString('1'), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
  }));
  return { xdr: new xdr.SorobanAuthorizationEntry({ credentials: cred, rootInvocation: inv }).toXDR('base64'), vault, a, to };
}

test('parses a propose authorisation', () => {
  const me = Keypair.random().publicKey();
  const e = entry('propose', me);
  const p = parseProposeEntry(e.xdr);
  expect(p).toMatchObject({ vault: e.vault, a: e.a, b: me, to: e.to, amount: 5n, credential: me, nested: 0, fn: 'propose' });
  expect(p.salt).toBe('01'.repeat(32));
});

test('reports the function and nested calls so the caller can refuse them', () => {
  const me = Keypair.random().publicKey();
  expect(parseProposeEntry(entry('cancel', me).xdr).fn).toBe('cancel');
  expect(parseProposeEntry(entry('propose', me, 1).xdr).nested).toBe(1);
});
```

`services/cosigner/src/server.test.ts`:

```ts
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AddressInfo } from 'node:net';
import { ethers } from 'ethers';
import { signRequest } from '@settlx/shared';
import { AuditLog } from './audit';
import { startServer, type Deps } from './server';

const key = randomBytes(32);
const evmKey = ethers.Wallet.createRandom();

function deps(overrides: Partial<Deps> = {}): Deps {
  return {
    hmacKey: key,
    audit: AuditLog.open(join(mkdtempSync(join(tmpdir(), 'cs-')), 'a.jsonl')),
    limits: { 'ethereum-sepolia': { perMove: 10n, per24h: 20n, hotCeiling: 100n } },
    evm: { chainId: 11155111n, wallet: evmKey, facts: async () => ({ vaultFromRegistry: true, vaultListed: true, iAmOwner: true, destinationKind: 'hot', destinationCompromised: false, hotBalance: 0n }) },
    stellar: null,
    now: () => Date.now(),
    ...overrides,
  };
}

async function call(port: number, path: string, body: object, signed = true) {
  const s = JSON.stringify(body);
  const h = signed ? signRequest(key, 'POST', path, s) : {};
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: s });
  return { status: r.status, json: await r.json() };
}

test('signs an allowed EVM refill and logs it', async () => {
  const d = deps();
  const srv = await startServer(d, 0, '127.0.0.1');
  const port = (srv.address() as AddressInfo).port;
  const vault = ethers.Wallet.createRandom().address;
  const to = ethers.Wallet.createRandom().address;
  const salt = ethers.hexlify(ethers.randomBytes(32));
  const r = await call(port, '/v1/sepolia/transfer-signature', { vault, to, amount: '5', salt, reason: 'REFILL' });
  expect(r.status).toBe(200);
  const domain = { name: 'SettlX reserve vault', version: '1', chainId: 11155111n, verifyingContract: vault };
  const types = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };
  expect(ethers.verifyTypedData(domain, types, { to, amount: 5n, salt }, r.json.signature)).toBe(evmKey.address);
  expect(d.audit.signedSince('ethereum-sepolia', 0)).toBe(5n);
  srv.close();
});

test('refuses an unsigned request and a policy violation', async () => {
  const srv = await startServer(deps(), 0, '127.0.0.1');
  const port = (srv.address() as AddressInfo).port;
  const body = { vault: ethers.ZeroAddress, to: ethers.ZeroAddress, amount: '50', salt: '0x' + '00'.repeat(32), reason: 'REFILL' };
  expect((await call(port, '/v1/sepolia/transfer-signature', body, false)).status).toBe(401);
  expect((await call(port, '/v1/sepolia/transfer-signature', body)).status).toBe(403);
  srv.close();
});
```

Run: `corepack pnpm --filter @settlx/cosigner exec jest`
Expected: FAIL — modules not found.

- [ ] **Step 2: Implement the audit log**

`services/cosigner/src/audit.ts`:

```ts
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

/**
 * Every request the co-signer answered, signed or refused, chained by hash.
 * It is also the co-signer's memory: the rolling refill total and the set of
 * transfer ids it signed (which the monitor compares against what appears on
 * chain) come from here and nowhere else. Back it up off this host.
 */
export class AuditBroken extends Error {}

export interface AuditRecord {
  at: number; network: string; kind: 'evm' | 'stellar'; reason: string;
  vault: string; to: string; amount: string; id: string; decision: string;
}
type Line = AuditRecord & { prev: string; hash: string };

const GENESIS = '0'.repeat(64);
const hashOf = (r: AuditRecord, prev: string) => createHash('sha256').update(prev + JSON.stringify(r)).digest('hex');

export class AuditLog {
  private constructor(private path: string, private lines: Line[]) {}

  static open(path: string): AuditLog {
    if (!existsSync(path)) writeFileSync(path, '', { mode: 0o600 });
    const lines: Line[] = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    let prev = GENESIS;
    for (const [i, l] of lines.entries()) {
      const { prev: p, hash, ...rec } = l;
      if (p !== prev || hash !== hashOf(rec, prev)) throw new AuditBroken(`audit log broken at line ${i + 1}`);
      prev = hash;
    }
    return new AuditLog(path, lines);
  }

  append(rec: AuditRecord): string {
    const prev = this.lines.at(-1)?.hash ?? GENESIS;
    const line: Line = { ...rec, prev, hash: hashOf(rec, prev) };
    appendFileSync(this.path, JSON.stringify(line) + '\n');
    this.lines.push(line);
    return line.hash;
  }

  signedSince(network: string, sinceMs: number): bigint {
    return this.lines
      .filter((l) => l.network === network && l.decision === 'signed' && l.reason === 'REFILL' && l.at >= sinceMs)
      .reduce((t, l) => t + BigInt(l.amount), 0n);
  }

  proposalsSigned(network: string): Set<string> {
    return new Set(this.lines.filter((l) => l.network === network && l.decision === 'signed').map((l) => l.id));
  }
}
```

- [ ] **Step 3: Implement the EVM side**

`services/cosigner/src/evm.ts`:

```ts
import { ethers } from 'ethers';
import type { ChainFacts } from './policy';

export function evmTransferTypedData(chainId: bigint, vault: string, to: string, amount: bigint, salt: string) {
  return {
    domain: { name: 'SettlX reserve vault', version: '1', chainId, verifyingContract: vault },
    types: { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] },
    value: { to, amount, salt },
  };
}

export function evmTransferId(to: string, amount: bigint, salt: string): string {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256', 'bytes32'], [to, amount, salt]));
}

const REGISTRY = [
  'function isVault(address) view returns (bool)',
  'function isCompromised(address) view returns (bool)',
  'function entries(address) view returns (uint8 kind, uint64 activeAt)',
];
const FACTORY = ['function fromFactory(address) view returns (bool)'];
const VAULT = ['function owner1() view returns (address)'];
const ERC20 = ['function balanceOf(address) view returns (uint256)'];

/** Everything the policy needs, read from the co-signer's own RPC. */
export async function readEvmFacts(
  provider: ethers.Provider, registry: string, factory: string, token: string,
  vault: string, to: string, hot: string, me: string,
): Promise<ChainFacts> {
  const r = new ethers.Contract(registry, REGISTRY, provider);
  const f = new ethers.Contract(factory, FACTORY, provider);
  const [fromFactory, entry, compromised, hotBalance] = await Promise.all([
    f.fromFactory(vault) as Promise<boolean>, r.entries(to), r.isCompromised(to) as Promise<boolean>,
    new ethers.Contract(token, ERC20, provider).balanceOf(hot) as Promise<bigint>,
  ]);
  const vaultEntry = await r.entries(vault);
  const owner1 = fromFactory ? await new ethers.Contract(vault, VAULT, provider).owner1() : ethers.ZeroAddress;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const live = (e: any) => Number(e.kind) !== 0 && BigInt(e.activeAt) <= now;
  return {
    vaultFromRegistry: fromFactory,
    vaultListed: Number(vaultEntry.kind) === 1,
    iAmOwner: owner1.toLowerCase() === me.toLowerCase(),
    destinationKind: !live(entry) ? 'none' : Number(entry.kind) === 1 ? 'vault' : (to.toLowerCase() === hot.toLowerCase() ? 'hot' : 'none'),
    destinationCompromised: compromised,
    hotBalance,
  };
}
```

`vaultListed` is true for a vault the registry still lists even before its delay ends, so a ROTATING vault that is draining still qualifies; a not-yet-active vault cannot hold money in the first place.

- [ ] **Step 4: Implement the Stellar side**

`services/cosigner/src/stellar.ts`:

```ts
import { Address, Contract, Keypair, rpc, scValToNative, TransactionBuilder, xdr, nativeToScVal, BASE_FEE, Account } from '@stellar/stellar-sdk';
import type { ChainFacts } from './policy';

export interface ParsedEntry { fn: string; vault: string; a: string; b: string; to: string; amount: bigint; salt: string; credential: string; nested: number }

/** Decode exactly what the co-signer is being asked to authorise. */
export function parseProposeEntry(entryXdr: string): ParsedEntry {
  const e = xdr.SorobanAuthorizationEntry.fromXDR(entryXdr, 'base64');
  if (e.credentials().switch().name !== 'sorobanCredentialsAddress') throw new Error('not an address credential');
  const credential = Address.fromScAddress(e.credentials().address().address()).toString();
  const root = e.rootInvocation();
  if (root.function().switch().name !== 'sorobanAuthorizedFunctionTypeContractFn') throw new Error('not a contract call');
  const call = root.function().contractFn();
  const fn = call.functionName().toString();
  const args = call.args();
  const native = (i: number) => (args[i] ? scValToNative(args[i]) : undefined);
  return {
    fn,
    vault: Address.fromScAddress(call.contractAddress()).toString(),
    a: String(native(0) ?? ''), b: String(native(1) ?? ''), to: String(native(2) ?? ''),
    amount: BigInt(native(3) ?? 0),
    salt: args[4] ? Buffer.from(native(4) as Buffer).toString('hex') : '',
    credential,
    nested: root.subInvocations().length,
  };
}

/** Read-only contract call through simulation. */
export async function view(server: rpc.Server, passphrase: string, contractId: string, fn: string, args: xdr.ScVal[]): Promise<any> {
  const source = new Account(Keypair.random().publicKey(), '0');
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: passphrase })
    .addOperation(new Contract(contractId).call(fn, ...args)).setTimeout(30).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}

export async function readStellarFacts(
  server: rpc.Server, passphrase: string, registry: string, assetContract: string,
  vault: string, to: string, hot: string, me: string,
): Promise<ChainFacts> {
  const a = (s: string) => new Address(s).toScVal();
  const [fromRegistry, kindOfVault, kindOfTo, isDest, compromised, owners, hotBalance] = await Promise.all([
    view(server, passphrase, registry, 'from_registry', [a(vault)]),
    view(server, passphrase, registry, 'kind_of', [a(vault)]),
    view(server, passphrase, registry, 'kind_of', [a(to)]),
    view(server, passphrase, registry, 'is_destination', [a(to)]),
    view(server, passphrase, registry, 'is_compromised', [a(to)]),
    fromRegistryOwners(server, passphrase, vault),
    view(server, passphrase, assetContract, 'balance', [a(hot)]),
  ]);
  return {
    vaultFromRegistry: Boolean(fromRegistry),
    vaultListed: Number(kindOfVault) === 1,
    iAmOwner: owners[1] === me,
    destinationKind: !isDest ? 'none' : Number(kindOfTo) === 1 ? 'vault' : to === hot ? 'hot' : 'none',
    destinationCompromised: Boolean(compromised),
    hotBalance: BigInt(hotBalance),
  };
}

async function fromRegistryOwners(server: rpc.Server, passphrase: string, vault: string): Promise<string[]> {
  try { return (await view(server, passphrase, vault, 'owners', [])) as string[]; } catch { return []; }
}

export { nativeToScVal };
```

- [ ] **Step 5: Implement the server**

`services/cosigner/src/server.ts`:

```ts
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { ethers } from 'ethers';
import { authorizeEntry, Keypair, xdr } from '@stellar/stellar-sdk';
import { verifyRequest, CosignerAuthError } from '@settlx/shared';
import { decide, type ChainFacts, type Limits, type Reason } from './policy';
import { evmTransferTypedData, evmTransferId } from './evm';
import { parseProposeEntry } from './stellar';
import type { AuditLog } from './audit';

export interface Deps {
  hmacKey: Buffer;
  audit: AuditLog;
  limits: Record<string, Limits>;
  evm: { chainId: bigint; wallet: ethers.Wallet | ethers.HDNodeWallet; facts: (vault: string, to: string) => Promise<ChainFacts> } | null;
  stellar: {
    keypair: Keypair; passphrase: string;
    facts: (vault: string, to: string) => Promise<ChainFacts>;
    /** The vault's own transfer_id for (to, amount, salt), hex: the key the monitor matches on-chain proposals against. */
    transferId: (vault: string, to: string, amount: bigint, saltHex: string) => Promise<string>;
  } | null;
  now: () => number;
}

const REASONS: Reason[] = ['REFILL', 'ROTATION', 'SPREAD'];
const DAY = 24 * 3600 * 1000;

async function readBody(req: IncomingMessage): Promise<string> {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 64 * 1024) throw new Error('too large'); }
  return s;
}

export function startServer(d: Deps, port: number, host: string): Promise<Server> {
  const seen = new Set<string>();
  const srv = createServer(async (req, res) => {
    const reply = (code: number, body: object) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      if (req.method === 'GET' && req.url === '/v1/keys') {
        return reply(200, { evm: d.evm?.wallet.address ?? null, stellar: d.stellar?.keypair.publicKey() ?? null });
      }
      if (req.method !== 'POST') return reply(404, { error: 'not found' });
      const raw = await readBody(req);
      try { verifyRequest(d.hmacKey, 'POST', req.url ?? '', raw, req.headers as any, seen, d.now()); }
      catch (e) { if (e instanceof CosignerAuthError) return reply(401, { error: 'unauthorised' }); throw e; }
      const body = JSON.parse(raw);
      if (!REASONS.includes(body.reason)) return reply(400, { error: 'bad reason' });

      if (req.url === '/v1/sepolia/transfer-signature' && d.evm) {
        const network = 'ethereum-sepolia';
        const amount = BigInt(body.amount);
        const vault = ethers.getAddress(body.vault);
        const to = ethers.getAddress(body.to);
        const id = evmTransferId(to, amount, body.salt);
        const decision = decide({ network, vault, to, amount, reason: body.reason }, await d.evm.facts(vault, to),
          d.limits[network], d.audit.signedSince(network, d.now() - DAY));
        const base = { at: d.now(), network, kind: 'evm' as const, reason: body.reason, vault, to, amount: amount.toString(), id };
        if (!decision.ok) { d.audit.append({ ...base, decision: `refused: ${decision.reason}` }); return reply(403, { error: decision.reason }); }
        const t = evmTransferTypedData(d.evm.chainId, vault, to, amount, body.salt);
        const signature = await d.evm.wallet.signTypedData(t.domain, t.types, t.value);
        d.audit.append({ ...base, decision: 'signed' });
        return reply(200, { signature, address: d.evm.wallet.address });
      }

      if (req.url === '/v1/stellar/authorize' && d.stellar) {
        const network = 'stellar-testnet';
        const p = parseProposeEntry(body.entry);
        const me = d.stellar.keypair.publicKey();
        const shape = p.fn !== 'propose' ? 'only propose is co-signed'
          : p.nested !== 0 ? 'nested calls are not co-signed'
          : p.credential !== me || p.b !== me ? 'this key is not the second signer' : null;
        const base = { at: d.now(), network, kind: 'stellar' as const, reason: body.reason, vault: p.vault, to: p.to, amount: p.amount.toString(), id: `${p.vault}:${p.salt}` };
        if (shape) { d.audit.append({ ...base, decision: `refused: ${shape}` }); return reply(403, { error: shape }); }
        base.id = `${p.vault}:${await d.stellar.transferId(p.vault, p.to, p.amount, p.salt)}`;
        const decision = decide({ network, vault: p.vault, to: p.to, amount: p.amount, reason: body.reason },
          await d.stellar.facts(p.vault, p.to), d.limits[network], d.audit.signedSince(network, d.now() - DAY));
        if (!decision.ok) { d.audit.append({ ...base, decision: `refused: ${decision.reason}` }); return reply(403, { error: decision.reason }); }
        const signed = await authorizeEntry(xdr.SorobanAuthorizationEntry.fromXDR(body.entry, 'base64'), d.stellar.keypair,
          Number(body.validUntilLedger), d.stellar.passphrase);
        d.audit.append({ ...base, decision: 'signed' });
        return reply(200, { entry: signed.toXDR('base64') });
      }
      return reply(404, { error: 'not found' });
    } catch (e) {
      return reply(500, { error: 'internal' });
    }
  });
  return new Promise((ok) => srv.listen(port, host, () => ok(srv)));
}
```

A Stellar request refused for its shape is logged under `vault:salt`; a request that reaches the policy is logged under `vault:<transfer id>`, the same key the monitor (Step 6) reads from the vault's `proposed` events. The test's `deps()` passes `stellar: null`, so the test needs no Stellar stub.

- [ ] **Step 6: Implement the monitor**

`services/cosigner/src/monitor.ts`:

```ts
import { ethers } from 'ethers';
import type { AuditLog } from './audit';

/**
 * Runs on the co-signer host, not the deal-engine's: it must keep watching
 * when the deal-engine host is the thing that was taken. Pages the guardians
 * (ALERT_WEBHOOK_URL) on:
 *   - any registry announcement, removal or compromise declaration;
 *   - any vault proposal whose id this co-signer did not sign (two other
 *     keys moved money: server + cold, which should never happen unattended);
 *   - every proposal at all, at a lower priority, so a human sees each move a day before it lands.
 */
export async function alert(url: string | undefined, text: string, urgent: boolean): Promise<void> {
  if (!url) { console.warn(`[alert${urgent ? ' URGENT' : ''}] ${text}`); return; }
  await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `${urgent ? 'URGENT ' : ''}${text}` }) })
    .catch((e) => console.error('alert failed', e));
}

const REG_EVENTS = [
  'event Announced(address indexed who, uint8 kind, uint64 activeAt)',
  'event Removed(address indexed who)',
  'event Compromised(address indexed who, address indexed by)',
];
const VAULT_EVENTS = ['event Proposed(bytes32 indexed id, address indexed to, uint256 amount, uint64 readyAt)'];

export async function watchEvm(provider: ethers.Provider, registry: string, audit: AuditLog, webhook: string | undefined,
  fromBlock: number, onCursor: (b: number) => void): Promise<void> {
  const reg = new ethers.Interface(REG_EVENTS);
  const vault = new ethers.Interface(VAULT_EVENTS);
  let cursor = fromBlock;
  for (;;) {
    try {
      const head = await provider.getBlockNumber();
      const to = Math.min(head, cursor + 2000);
      if (to > cursor) {
        for (const l of await provider.getLogs({ address: registry, fromBlock: cursor + 1, toBlock: to })) {
          const ev = reg.parseLog(l);
          if (ev) await alert(webhook, `Sepolia registry ${ev.name}: ${ev.args[0]} (tx ${l.transactionHash})`, true);
        }
        const topic = vault.getEvent('Proposed')!.topicHash;
        for (const l of await provider.getLogs({ topics: [topic], fromBlock: cursor + 1, toBlock: to })) {
          const ev = vault.parseLog(l)!;
          const ours = audit.proposalsSigned('ethereum-sepolia').has(ev.args.id);
          await alert(webhook, `Sepolia vault ${l.address} proposed ${ev.args.amount} to ${ev.args.to}, runs at ${new Date(Number(ev.args.readyAt) * 1000).toISOString()}${ours ? '' : ' -- NOT co-signed by us'}`, !ours);
        }
        cursor = to;
        onCursor(cursor);
      }
    } catch (e) {
      console.error('evm watch', e);
    }
    await new Promise((r) => setTimeout(r, 30_000));
  }
}
```

Append the Stellar watcher to the same file:

```ts
import { Address, nativeToScVal, rpc, scValToNative } from '@stellar/stellar-sdk';
import { view } from './stellar';

export async function watchStellar(server: rpc.Server, passphrase: string, registry: string, audit: AuditLog,
  webhook: string | undefined, startLedger: number, onCursor: (l: number) => void): Promise<void> {
  let cursor = startLedger;
  const sym = (v: any) => String(scValToNative(v));
  for (;;) {
    try {
      const head = (await server.getLatestLedger()).sequence;
      if (head > cursor) {
        const reg = await server.getEvents({ startLedger: cursor + 1, filters: [{ type: 'contract', contractIds: [registry] }], limit: 200 });
        for (const e of reg.events) {
          const name = sym(e.topic[0]);
          if (['announced', 'removed', 'compromis'].includes(name)) {
            await alert(webhook, `Stellar registry ${name}: ${sym(e.topic[1])} (tx ${e.txHash})`, true);
          }
        }
        const all = await server.getEvents({ startLedger: cursor + 1,
          filters: [{ type: 'contract', topics: [[nativeToScVal('proposed', { type: 'symbol' }).toXDR('base64'), '*']] }], limit: 200 });
        for (const e of all.events) {
          const vault = e.contractId?.toString() ?? '';
          const fromRegistry = await view(server, passphrase, registry, 'from_registry', [new Address(vault).toScVal()]).catch(() => false);
          if (!fromRegistry) continue;
          const id = Buffer.from(scValToNative(e.topic[1]) as Buffer).toString('hex');
          const [to, amount, readyAt] = scValToNative(e.value) as [string, bigint, bigint];
          const ours = audit.proposalsSigned('stellar-testnet').has(`${vault}:${id}`);
          await alert(webhook, `Stellar vault ${vault} proposed ${amount} to ${to}, runs at ${new Date(Number(readyAt) * 1000).toISOString()}${ours ? '' : ' -- NOT co-signed by us'}`, !ours);
        }
        cursor = head;
        onCursor(cursor);
      }
    } catch (e) {
      console.error('stellar watch', e);
    }
    await new Promise((r) => setTimeout(r, 30_000));
  }
}
```

Put the two `import` lines at the top of `monitor.ts` with the existing one. If `getEvents` rejects the wildcard topic filter on the RPC in use, drop the `topics` filter and keep only events whose `sym(e.topic[0]) === 'proposed'`.

In `main.ts`, start it beside `watchEvm`: `if (c.stellar && soroban) void watchStellar(soroban, c.stellar.passphrase, c.stellar.registry, audit, c.webhook, c.stellar.startLedger, () => {});` and import `watchStellar` from `./monitor`.

- [ ] **Step 7: Config and entry point**

`services/cosigner/src/config.ts`:

```ts
import { readFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { Keypair } from '@stellar/stellar-sdk';

/**
 * Everything comes from this host's own environment file
 * (/etc/settlx-cosigner/env, mode 0600, owned by the service user).
 * Key material is read from files, never from the environment, so it does
 * not appear in /proc/<pid>/environ.
 */
export function loadConfig() {
  const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
  const file = (k: string) => readFileSync(need(k), 'utf8').trim();
  const U = (v: string) => ethers.parseUnits(v, 6);
  return {
    listen: { host: need('COSIGNER_HOST'), port: Number(need('COSIGNER_PORT')) },
    hmacKey: Buffer.from(file('COSIGNER_HMAC_KEY_FILE'), 'hex'),
    auditPath: need('COSIGNER_AUDIT_PATH'),
    webhook: process.env.ALERT_WEBHOOK_URL,
    sepolia: process.env.SEPOLIA_RPC ? {
      rpc: need('SEPOLIA_RPC'), registry: need('SEPOLIA_REGISTRY'), factory: need('SEPOLIA_FACTORY'),
      token: need('SEPOLIA_TOKEN'), hot: need('SEPOLIA_PAYOUT'), startBlock: Number(need('SEPOLIA_START_BLOCK')),
      wallet: new ethers.Wallet(file('SEPOLIA_COSIGNER_KEY_FILE')),
      limits: { perMove: U(need('SEPOLIA_PER_MOVE')), per24h: U(need('SEPOLIA_PER_24H')), hotCeiling: U(need('SEPOLIA_HOT_CEILING')) },
    } : null,
    stellar: process.env.STELLAR_RPC ? {
      rpc: need('STELLAR_RPC'), passphrase: need('STELLAR_PASSPHRASE'), registry: need('STELLAR_REGISTRY'),
      asset: need('STELLAR_ASSET_CONTRACT'), hot: need('STELLAR_HOT'), startLedger: Number(need('STELLAR_START_LEDGER')),
      keypair: Keypair.fromSecret(file('STELLAR_COSIGNER_SECRET_FILE')),
      limits: { perMove: U(need('STELLAR_PER_MOVE')), per24h: U(need('STELLAR_PER_24H')), hotCeiling: U(need('STELLAR_HOT_CEILING')) },
    } : null,
  };
}
```

`services/cosigner/src/main.ts`:

```ts
import { ethers } from 'ethers';
import { Address, nativeToScVal, rpc } from '@stellar/stellar-sdk';
import { loadConfig } from './config';
import { AuditLog } from './audit';
import { readEvmFacts } from './evm';
import { readStellarFacts, view } from './stellar';
import { startServer } from './server';
import { watchEvm } from './monitor';

async function main() {
  const c = loadConfig();
  const audit = AuditLog.open(c.auditPath);
  const provider = c.sepolia ? new ethers.JsonRpcProvider(c.sepolia.rpc) : null;
  const soroban = c.stellar ? new rpc.Server(c.stellar.rpc) : null;
  await startServer({
    hmacKey: c.hmacKey, audit, now: () => Date.now(),
    limits: { ...(c.sepolia ? { 'ethereum-sepolia': c.sepolia.limits } : {}), ...(c.stellar ? { 'stellar-testnet': c.stellar.limits } : {}) },
    evm: c.sepolia && provider ? {
      chainId: 11155111n, wallet: c.sepolia.wallet,
      facts: (vault, to) => readEvmFacts(provider, c.sepolia!.registry, c.sepolia!.factory, c.sepolia!.token, vault, to, c.sepolia!.hot, c.sepolia!.wallet.address),
    } : null,
    stellar: c.stellar && soroban ? {
      keypair: c.stellar.keypair, passphrase: c.stellar.passphrase,
      facts: (vault, to) => readStellarFacts(soroban, c.stellar!.passphrase, c.stellar!.registry, c.stellar!.asset, vault, to, c.stellar!.hot, c.stellar!.keypair.publicKey()),
      transferId: async (vault, to, amount, saltHex) => Buffer.from(await view(soroban, c.stellar!.passphrase, vault, 'transfer_id',
        [new Address(to).toScVal(), nativeToScVal(amount, { type: 'i128' }), nativeToScVal(Buffer.from(saltHex, 'hex'))])).toString('hex'),
    } : null,
  }, c.listen.port, c.listen.host);
  console.log(`cosigner listening on ${c.listen.host}:${c.listen.port}`);
  if (c.sepolia && provider) void watchEvm(provider, c.sepolia.registry, audit, c.webhook, c.sepolia.startBlock, () => {});
}

main().catch((e) => { console.error(e); process.exit(1); });
```

- [ ] **Step 8: Run all co-signer tests and the typecheck**

Run: `corepack pnpm --filter @settlx/cosigner exec jest` then `corepack pnpm --filter @settlx/cosigner typecheck`
Expected: all PASS; typecheck clean.

- [ ] **Step 9: Commit**

```bash
git add services/cosigner/src pnpm-lock.yaml
git commit -m "Co-signer service: signs only what its policy allows, keeps a hash-chained log, and pages guardians on every move"
```

---

### Task 10 (SettlX): deal-engine keeps one key per vault, decides delays in one place, talks to the co-signer

**Files:**
- Create: `services/deal-engine/src/rails/reserves/delay.ts`, `services/deal-engine/src/rails/reserves/delay.test.ts`
- Create: `services/deal-engine/src/rails/reserves/cosigner.ts`, `services/deal-engine/src/rails/reserves/cosigner.test.ts`
- Modify: `services/deal-engine/src/rails/reserves/runner.ts`, `services/deal-engine/src/rails/reserves/runner.test.ts`
- Modify: `services/deal-engine/src/rails/reserves/index.ts`
- Modify: `services/deal-engine/src/deal.repository.ts`

**Interfaces:**
- Produces:
  - `vaultDelaySecs(network: string, env = process.env): number` — throws `Error` if below 86400 without `RAILS_ALLOW_SHORT_DELAYS=1` on a testnet.
  - `TESTNETS = ['ethereum-sepolia', 'stellar-testnet']`.
  - `cosignerPost<T>(path: string, body: object, env = process.env): Promise<T>` — HMAC-signs with `RAILS_COSIGNER_HMAC_KEY` (hex), posts to `RAILS_COSIGNER_URL`; throws `CosignerRefused` (status 403, carries the reason) or `Error`.
  - `ReserveDriver.createVault(): Promise<{ address: string; owners: string[]; serverSecret: string; activeAt: Date }>`
  - `ReserveDriver.proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason']): Promise<{ readyAt: Date; signed?: string; tx?: string }>`
  - `ReserveStore.serverSecret(vaultId: string): Promise<string>`; `ReserveStore.addVault(v: { network; address; owners; serverSecret; activeAt; replaces })`
  - `DealRepository.railVaultServerSecret(vaultId: string): Promise<string>`; `addRailVault` takes `serverSecret` and writes exactly one `rail_vault_keys` row (for `owners[0]`).

- [ ] **Step 1: Write the failing tests**

`services/deal-engine/src/rails/reserves/delay.test.ts`:

```ts
import { vaultDelaySecs } from './delay';

test('defaults to a day', () => {
  expect(vaultDelaySecs('ethereum-sepolia', {})).toBe(86400);
});

test('a short delay needs the explicit override, and only on a testnet', () => {
  expect(() => vaultDelaySecs('ethereum-sepolia', { RAILS_VAULT_DELAY_SECS: '300' })).toThrow(/below 24 h/);
  expect(vaultDelaySecs('ethereum-sepolia', { RAILS_VAULT_DELAY_SECS: '300', RAILS_ALLOW_SHORT_DELAYS: '1' })).toBe(300);
  expect(() => vaultDelaySecs('ethereum-mainnet', { RAILS_VAULT_DELAY_SECS: '300', RAILS_ALLOW_SHORT_DELAYS: '1' })).toThrow(/below 24 h/);
});

test('a longer delay is always fine', () => {
  expect(vaultDelaySecs('ethereum-mainnet', { RAILS_VAULT_DELAY_SECS: '172800' })).toBe(172800);
});
```

`services/deal-engine/src/rails/reserves/cosigner.test.ts`:

```ts
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { verifyRequest } from '@settlx/shared';
import { cosignerPost, CosignerRefused } from './cosigner';

test('signs the request and returns the body; a 403 becomes CosignerRefused', async () => {
  const key = randomBytes(32);
  const seen = new Set<string>();
  const srv = createServer(async (req, res) => {
    let s = ''; for await (const c of req) s += c;
    verifyRequest(key, 'POST', req.url!, s, req.headers as any, seen);
    const b = JSON.parse(s);
    res.writeHead(b.refuse ? 403 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(b.refuse ? { error: 'no' } : { ok: b.x }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const env = { RAILS_COSIGNER_URL: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, RAILS_COSIGNER_HMAC_KEY: key.toString('hex') };
  await expect(cosignerPost('/v1/x', { x: 7 }, env)).resolves.toEqual({ ok: 7 });
  await expect(cosignerPost('/v1/x', { refuse: true }, env)).rejects.toBeInstanceOf(CosignerRefused);
  srv.close();
});
```

In `runner.test.ts`, update the fake driver and fake store to the new interface: the fake `createVault` returns `{ address, owners: [a, b, c], serverSecret: 's0', activeAt }`; the fake `proposeMove` records `(vault.id, serverSecret, to, amount, ref, reason)`; the fake store implements `serverSecret: async () => 's0'` and `addVault` records `serverSecret`. Add one assertion to the existing rotation/refill test:

```ts
  expect(driver.proposed[0]).toEqual(expect.objectContaining({ serverSecret: 's0', reason: 'REFILL' }));
```

(Adapt to the names the current `runner.test.ts` uses for its fakes; keep every existing assertion.)

Run: `corepack pnpm --filter @settlx/deal-engine exec jest src/rails/reserves`
Expected: FAIL — `delay`, `cosigner` missing; runner test fails on the new assertion.

- [ ] **Step 2: Implement `delay.ts` and `cosigner.ts`**

`services/deal-engine/src/rails/reserves/delay.ts`:

```ts
/**
 * How long a vault transfer and a new destination wait. One place, so no
 * driver or script can pick its own. A day unless a test network is
 * explicitly allowed to run faster for a demo; the contracts enforce the
 * same floor on every chain that is not a test network.
 */
export const TESTNETS = ['ethereum-sepolia', 'stellar-testnet'];
const DAY = 86400;

export function vaultDelaySecs(network: string, env: Record<string, string | undefined> = process.env): number {
  const asked = Number(env.RAILS_VAULT_DELAY_SECS ?? DAY);
  if (!Number.isInteger(asked) || asked <= 0) throw new Error(`RAILS_VAULT_DELAY_SECS=${env.RAILS_VAULT_DELAY_SECS} is not a delay`);
  if (asked >= DAY) return asked;
  if (env.RAILS_ALLOW_SHORT_DELAYS === '1' && TESTNETS.includes(network)) return asked;
  throw new Error(`vault delay ${asked}s on ${network} is below 24 h`);
}
```

`services/deal-engine/src/rails/reserves/cosigner.ts`:

```ts
import { signRequest } from '@settlx/shared';

/** The co-signer said no: its policy, not a fault. Carries its reason. */
export class CosignerRefused extends Error {}

export async function cosignerPost<T>(path: string, body: object, env: Record<string, string | undefined> = process.env): Promise<T> {
  const url = env.RAILS_COSIGNER_URL;
  const key = env.RAILS_COSIGNER_HMAC_KEY;
  if (!url || !key) throw new Error('RAILS_COSIGNER_URL and RAILS_COSIGNER_HMAC_KEY are required');
  const s = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  const r = await fetch(url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signRequest(Buffer.from(key, 'hex'), 'POST', path, s) },
    body: s,
    signal: AbortSignal.timeout(30_000),
  });
  const json = await r.json().catch(() => ({}));
  if (r.status === 403) throw new CosignerRefused(String((json as any).error ?? 'refused'));
  if (!r.ok) throw new Error(`cosigner ${path}: HTTP ${r.status}`);
  return json as T;
}
```

Add `"@settlx/shared": "workspace:*"` to `services/deal-engine/package.json` dependencies if it is not already there, then `corepack pnpm install`.

- [ ] **Step 3: Change the runner contract**

In `runner.ts`:
- `createVault(): Promise<{ address: string; owners: string[]; serverSecret: string; activeAt: Date }>;` with doc comment "Open a fresh vault: owner 0 is a new key held here; owners 1 and 2 are the co-signer's and the cold key, stamped by the registry."
- `proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason']): Promise<{ readyAt: Date; signed?: string; tx?: string }>;`
- In `ReserveStore`: replace `secrets(vaultId: string): Promise<string[]>;` with `serverSecret(vaultId: string): Promise<string>;` and in `addVault`'s parameter replace `secrets: string[]` with `serverSecret: string`.
- In `reservesTick`'s `refill`/`drain` branch:

```ts
            const p = await d.proposeMove(v!, await s.serverSecret(v!.id), to, a.amount, ref, a.kind === 'refill' ? 'REFILL' : 'ROTATION');
```

In `index.ts` `reserveStore`: `serverSecret: (id) => repo.railVaultServerSecret(id),` replacing `secrets`.

In `deal.repository.ts`:

```ts
  /** The deal-engine's own owner key of a vault (owner 0). The other two are never here. */
  async railVaultServerSecret(vaultId: string): Promise<string> {
    const vault = (await db.select().from(schema.railVaults).where(eq(schema.railVaults.id, vaultId)).limit(1))[0];
    const owner0 = (vault?.owners as string[] | undefined)?.[0];
    if (!owner0) throw new Error(`vault ${vaultId} has no owners`);
    const row = (await db.select().from(schema.railVaultKeys).where(and(eq(schema.railVaultKeys.vaultId, vaultId), eq(schema.railVaultKeys.owner, owner0))).limit(1))[0];
    if (!row) throw new Error(`no server key for vault ${vaultId}`);
    return (await decryptField(keys(), { scope: { kind: 'global' }, table: 'rail_vault_keys', column: 'secret', rowId: `${vaultId}:${owner0}` }, row.secret))!;
  }

  async addRailVault(v: { network: string; address: string; owners: string[]; serverSecret: string; activeAt: Date; replaces: string | null }) {
    const id = randomUUID();
    await db.insert(schema.railVaults).values({
      id, network: v.network, address: v.address, owners: v.owners, status: 'ANNOUNCED', activeAt: v.activeAt, replaces: v.replaces,
    });
    const owner0 = v.owners[0];
    const secret = await encryptField(keys(), { scope: { kind: 'global' }, table: 'rail_vault_keys', column: 'secret', rowId: `${id}:${owner0}` }, v.serverSecret);
    await db.insert(schema.railVaultKeys).values({ vaultId: id, owner: owner0, secret: secret! });
    return id;
  }
```

Keep `railVaultSecrets` but rename it `legacyRailVaultSecrets` with the doc comment "Custody v1 only: all three keys of a pre-v2 vault. Used by migrate-custody-v2.ts and nothing else; deleted with those rows." Update the `railVaultKeys` schema comment to: "The deal-engine's own owner key (owner 0) of each vault. Owners 1 and 2 (co-signer, cold) are never stored here. Pre-v2 vaults had three rows each; migrate-custody-v2.ts removes them."

- [ ] **Step 4: Run to verify**

Run: `corepack pnpm --filter @settlx/deal-engine exec jest src/rails/reserves` then `corepack pnpm --filter @settlx/deal-engine typecheck`
Expected: tests PASS. The typecheck fails in `sepolia-vaults.ts` and `stellar-vaults.ts` (old driver shapes) and in `migrate-sepolia.ts` / `e2e-rotation.ts` if they call the old store; those are rewritten in Tasks 11, 12 and 15. Delete `migrate-sepolia.ts` now (its one-off job is done and it relies on the governance key this plan removes). Do not commit until Task 12 makes the typecheck clean.

- [ ] **Step 5: Hold the commit**

No commit at the end of this task: the drivers must change in the same commit series to keep `main` type-clean. Tasks 10–12 commit together at the end of Task 12.

---

### Task 11 (SettlX): Sepolia driver v2

**Files:**
- Create: `services/deal-engine/src/rails/reserves/abi/VaultFactory.json`, `VaultRegistry.json`, `RedemptionPayout.json`, `ReserveVault.json` (from Task 4 Step 6)
- Rewrite: `services/deal-engine/src/rails/reserves/sepolia-vaults.ts`
- Test: `services/deal-engine/src/rails/reserves/sepolia-vaults.test.ts`
- Modify: `services/deal-engine/src/rails/sepolia.ts` (drop `governance`), `services/deal-engine/src/rails/reserves/index.ts`
- Delete: `services/deal-engine/src/rails/reserves/ReserveVault.json` (moved under `abi/`)

**Interfaces:**
- Consumes: `cosignerPost` (Task 10), contracts of Tasks 1–3.
- Produces: `sepoliaReserveDriver(rail: SepoliaRail, deps: SepoliaVaultDeps): ReserveDriver` where

```ts
export interface SepoliaVaultDeps {
  factory: ethers.Contract;   // VaultFactory, connected to rail.operator
  registry: ethers.Contract;  // VaultRegistry, read-only
  vaultAt(address: string): ethers.Contract; // ReserveVault, connected to rail.operator
  cosign(body: { vault: string; to: string; amount: string; salt: string; reason: string }): Promise<{ signature: string }>;
  newServerKey(): ethers.Wallet | ethers.HDNodeWallet;
  now(): Date;
}
export function sepoliaVaultDeps(rail: SepoliaRail, factory: string, registry: string): SepoliaVaultDeps;
```

- [ ] **Step 1: Write the failing test**

`services/deal-engine/src/rails/reserves/sepolia-vaults.test.ts`:

```ts
import { ethers } from 'ethers';
import { sepoliaReserveDriver, type SepoliaVaultDeps } from './sepolia-vaults';

function fakeRail() {
  const calls: string[] = [];
  return {
    calls,
    rail: {
      chainId: 11155111n,
      operator: { reset: () => calls.push('reset') },
      escrow: { target: '0xescrow', sweepTo: async (v: string, a: bigint) => { calls.push(`sweepTo ${v} ${a}`); return { hash: '0xs', wait: async () => ({ status: 1 }) }; } },
      payout: { target: '0xpayout', park: async (v: string, a: bigint) => { calls.push(`park ${v} ${a}`); return { hash: '0xp', wait: async () => ({ status: 1 }) }; } },
      token: { balanceOf: async () => 0n },
    } as any,
  };
}

test('createVault keeps exactly one key: the new owner 0', async () => {
  const { rail } = fakeRail();
  const server = ethers.Wallet.createRandom();
  const deps: SepoliaVaultDeps = {
    factory: { create: async (o: string) => ({ hash: '0xc', wait: async () => ({ status: 1, logs: [{ vault: '0xV', owner0: o }] }) }), interface: { parseLog: (l: any) => ({ name: 'VaultCreated', args: { vault: l.vault, owner0: l.owner0, cosigner: '0xCO', cold: '0xCOLD', activeAt: 1_000n } }) } } as any,
    registry: {} as any, vaultAt: () => ({}) as any, cosign: async () => ({ signature: '0x' }),
    newServerKey: () => server, now: () => new Date(0),
  };
  const v = await sepoliaReserveDriver(rail, deps).createVault();
  expect(v).toEqual({ address: '0xV', owners: [server.address, '0xCO', '0xCOLD'], serverSecret: server.privateKey, activeAt: new Date(1_000_000) });
});

test('proposeMove signs as owner 0 and asks the co-signer for the second signature', async () => {
  const { rail } = fakeRail();
  const server = ethers.Wallet.createRandom();
  const vaultAddr = ethers.Wallet.createRandom().address;
  const to = ethers.Wallet.createRandom().address;
  const salt = ethers.hexlify(ethers.randomBytes(32));
  let proposed: any[] = [];
  let asked: any;
  const deps: SepoliaVaultDeps = {
    factory: {} as any, registry: {} as any, newServerKey: () => server, now: () => new Date(0),
    cosign: async (b) => { asked = b; return { signature: '0xcosig' }; },
    vaultAt: () => ({
      transferId: async () => '0xid', pending: async () => ({ readyAt: 0n }),
      propose: async (...a: any[]) => { proposed = a; return { hash: '0xt', wait: async () => ({ status: 1 }) }; },
    }) as any,
  };
  const d = sepoliaReserveDriver(rail, deps);
  await d.proposeMove({ id: 'v', address: vaultAddr, status: 'ACTIVE', activeAt: new Date(0), replaces: null }, server.privateKey, to, 5n, salt, 'REFILL');
  expect(asked).toEqual({ vault: vaultAddr, to, amount: '5', salt, reason: 'REFILL' });
  const domain = { name: 'SettlX reserve vault', version: '1', chainId: 11155111n, verifyingContract: vaultAddr };
  const types = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };
  expect(ethers.verifyTypedData(domain, types, { to, amount: 5n, salt }, proposed[3])).toBe(server.address);
  expect(proposed[4]).toBe('0xcosig');
});

test('park goes through the payout contract, not the admin drain', async () => {
  const { rail, calls } = fakeRail();
  const deps = { factory: {}, registry: {}, vaultAt: () => ({}), cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0) } as any;
  await sepoliaReserveDriver(rail, deps).park('0xV', 7n);
  expect(calls).toContain('park 0xV 7');
});
```

Run: `corepack pnpm --filter @settlx/deal-engine exec jest src/rails/reserves/sepolia-vaults.test.ts`
Expected: FAIL.

- [ ] **Step 2: Rewrite the driver**

`services/deal-engine/src/rails/reserves/sepolia-vaults.ts`:

```ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { payoutFloat, type SepoliaRail } from '../sepolia';
import { cosignerPost } from './cosigner';
import type { MoveRow, ReserveDriver, VaultRow } from './runner';

/**
 * Reserve vaults on Sepolia, custody v2.
 *
 * Each vault is built by the VaultFactory and owned by [owner0, cosigner,
 * cold]. owner0 is a fresh key per vault, generated here, and it is the only
 * owner key this service ever holds. A transfer out needs owner0 and the
 * co-signer, which signs only what its own policy allows; the cold key, on a
 * named person's hardware wallet, can cancel and recovers a vault if the
 * co-signer is lost. The operator key creates vaults, sweeps deposits into
 * them and parks spare float -- none of which can send money outside the
 * registry's own wallets.
 */
const abi = (name: string) => JSON.parse(readFileSync(join(__dirname, 'abi', `${name}.json`), 'utf8')).abi;

export interface SepoliaVaultDeps {
  factory: ethers.Contract;
  registry: ethers.Contract;
  vaultAt(address: string): ethers.Contract;
  cosign(body: { vault: string; to: string; amount: string; salt: string; reason: string }): Promise<{ signature: string }>;
  newServerKey(): ethers.Wallet | ethers.HDNodeWallet;
  now(): Date;
}

export function sepoliaVaultDeps(rail: SepoliaRail, factory: string, registry: string): SepoliaVaultDeps {
  return {
    factory: new ethers.Contract(factory, abi('VaultFactory'), rail.operator),
    registry: new ethers.Contract(registry, abi('VaultRegistry'), rail.provider),
    vaultAt: (a) => new ethers.Contract(a, abi('ReserveVault'), rail.operator),
    cosign: (b) => cosignerPost('/v1/sepolia/transfer-signature', b),
    newServerKey: () => ethers.Wallet.createRandom(),
    now: () => new Date(),
  };
}

const TRANSFER_TYPES = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };

export function sepoliaReserveDriver(rail: SepoliaRail, deps: SepoliaVaultDeps): ReserveDriver {
  const send = async (p: Promise<ethers.ContractTransactionResponse>) => {
    try {
      const tx = await p;
      const r = await tx.wait();
      if (!r || r.status !== 1) throw new Error(`transaction ${tx.hash} reverted`);
      return { hash: tx.hash, receipt: r };
    } catch (e) {
      rail.operator.reset();
      throw e;
    }
  };

  return {
    network: 'ethereum-sepolia',
    oneOutflowPerVault: false,
    hotAddress: () => rail.payout.target as string,
    hotBalance: () => payoutFloat(rail),
    inflowBalance: async () => (await rail.token.balanceOf(rail.escrow.target)) as bigint,
    vaultBalance: async (address) => (await rail.token.balanceOf(address)) as bigint,

    async createVault() {
      const server = deps.newServerKey();
      const { receipt } = await send(deps.factory.create(server.address));
      const ev = receipt.logs.map((l: any) => { try { return deps.factory.interface.parseLog(l); } catch { return null; } })
        .find((e: any) => e?.name === 'VaultCreated');
      if (!ev) throw new Error('factory did not report the vault');
      return {
        address: ev.args.vault as string,
        owners: [server.address, ev.args.cosigner as string, ev.args.cold as string],
        serverSecret: server.privateKey,
        activeAt: new Date(Number(ev.args.activeAt) * 1000),
      };
    },

    sweep: async (vault, amount) => (await send(rail.escrow.sweepTo(vault, amount))).hash,
    park: async (vault, amount) => (await send(rail.payout.park(vault, amount))).hash,

    async proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason']) {
      const v = deps.vaultAt(vault.address);
      const id = await v.transferId(to, amount, ref);
      const existing = await v.pending(id);
      if (existing.readyAt > 0n) return { readyAt: new Date(Number(existing.readyAt) * 1000) };
      const domain = { name: 'SettlX reserve vault', version: '1', chainId: rail.chainId, verifyingContract: vault.address };
      const mine = await new ethers.Wallet(serverSecret).signTypedData(domain, TRANSFER_TYPES, { to, amount, salt: ref });
      const { signature } = await deps.cosign({ vault: vault.address, to, amount: amount.toString(), salt: ref, reason });
      const { hash } = await send(v.propose(to, amount, ref, mine, signature));
      const p = await v.pending(id);
      return { readyAt: new Date(Number(p.readyAt) * 1000), tx: hash };
    },

    async executeMove(vault: VaultRow, move: MoveRow) {
      const v = deps.vaultAt(vault.address);
      const id = await v.transferId(move.toAddress, move.amount, move.ref);
      if (await v.spent(id)) return `already-done:${id}`;
      return (await send(v.execute(id))).hash;
    },

    async retire(vault: VaultRow) {
      if (await deps.registry.isVault(vault.address)) await send(deps.factory.retire(vault.address));
    },
  };
}
```

`deps.now` is used by the tests to pin time and by nothing else in the driver; if the linter flags it unused, keep it in the interface (Task 15 uses it) and reference it in `createVault`'s fallback when `activeAt` is absent: `activeAt: ev.args.activeAt ? new Date(Number(ev.args.activeAt) * 1000) : deps.now()`.

In `sepolia.ts`: remove the `governance` field, its doc comment and the `RAILS_SEPOLIA_GOVERNANCE_KEY` read; add `payout.park` to `PAYOUT_ABI` (`'function park(address vault, uint256 amount)'`). In `index.ts` `reserveDrivers`:

```ts
  const sepolia = sepoliaRail();
  const factory = process.env.RAILS_SEPOLIA_FACTORY;
  const registry = process.env.RAILS_SEPOLIA_REGISTRY;
  if (sepolia && factory && registry) out.push(sepoliaReserveDriver(sepolia, sepoliaVaultDeps(sepolia, factory, registry)));
```

and delete the module-level `DELAY_SECS` constant (the delay now lives in the contracts; `vaultDelaySecs` is used by deploy scripts and the custody check). Delete `REGISTRY_ABI`, `declareSepoliaCompromised` and `cancelSepoliaMove` from the old file: guardians act from their own wallets (runbook, Task 16), never through this service.

- [ ] **Step 3: Run**

Run: `corepack pnpm --filter @settlx/deal-engine exec jest src/rails/reserves/sepolia-vaults.test.ts`
Expected: 3 PASS. (Typecheck still waits on Task 12.)

---

### Task 12 (SettlX): Soroban invoke helper and Stellar vault driver

**Files:**
- Create: `services/deal-engine/src/rails/soroban.ts`, `services/deal-engine/src/rails/soroban.test.ts`
- Rewrite: `services/deal-engine/src/rails/reserves/stellar-vaults.ts`
- Test: `services/deal-engine/src/rails/reserves/stellar-vaults.test.ts`
- Modify: `services/deal-engine/src/rails/stellar.ts` (add `soroban: rpc.Server`, `registry: string | null`), `services/deal-engine/src/rails/reserves/index.ts`, `services/deal-engine/src/rails/reserves/e2e-rotation.ts`

**Interfaces:**
- Produces:

```ts
// soroban.ts
export interface InvokeDeps {
  server: Pick<rpc.Server, 'simulateTransaction' | 'sendTransaction' | 'getTransaction' | 'getLatestLedger' | 'getAccount'>;
  passphrase: string;
  source: Keypair;                          // pays fees, signs the envelope
}
export async function invoke(d: InvokeDeps, contract: string, fn: string, args: xdr.ScVal[],
  signers: Keypair[], cosign?: (entryXdr: string, validUntilLedger: number) => Promise<string>): Promise<{ hash: string; value: any }>;
export async function readContract(d: InvokeDeps, contract: string, fn: string, args: xdr.ScVal[]): Promise<any>;

// stellar-vaults.ts
export function stellarReserveDriver(rail: StellarRail, registry: string, decimals: number, invokeFn?: typeof invoke, readFn?: typeof readContract): ReserveDriver;
// amounts in and out are in the rail's units (`decimals`, 6 for USDC); the driver converts to and from the token contract's stroops
```

- [ ] **Step 1: Write the failing tests**

`services/deal-engine/src/rails/soroban.test.ts`:

```ts
import { Account, Address, Keypair, Networks, xdr, nativeToScVal, StrKey } from '@stellar/stellar-sdk';
import { invoke } from './soroban';

/**
 * A fake RPC that returns one address-credential auth entry for each named
 * signer and records what was finally sent.
 */
function fakeServer(authFor: string[]) {
  const sent: any[] = [];
  const contract = StrKey.encodeContract(Buffer.alloc(32, 9));
  const entry = (who: string) => new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: new Address(who).toScAddress(), nonce: xdr.Int64.fromString('1'), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(), functionName: 'propose', args: [] })),
      subInvocations: [] }),
  });
  const sim = {
    latestLedger: 100, minResourceFee: '100', cost: { cpuInsns: '0', memBytes: '0' }, events: [],
    transactionData: new (require('@stellar/stellar-sdk').SorobanDataBuilder)().build().toXDR('base64'),
    result: { auth: authFor.map(entry), retval: nativeToScVal(7) },
  };
  return {
    contract, sent,
    server: {
      getAccount: async (id: string) => new Account(id, '1'),
      getLatestLedger: async () => ({ sequence: 100 }),
      simulateTransaction: async () => sim,
      sendTransaction: async (tx: any) => { sent.push(tx); return { status: 'PENDING', hash: 'h' }; },
      getTransaction: async () => ({ status: 'SUCCESS', returnValue: nativeToScVal(7) }),
    } as any,
  };
}

test('signs local entries, hands the co-signer its own, and returns the value', async () => {
  const source = Keypair.random();
  const local = Keypair.random();
  const co = Keypair.random();
  const f = fakeServer([local.publicKey(), co.publicKey()]);
  const asked: string[] = [];
  const r = await invoke({ server: f.server, passphrase: Networks.TESTNET, source }, f.contract, 'propose', [], [local],
    async (e) => { asked.push(e); return e; });
  expect(asked).toHaveLength(1);
  expect(Address.fromScAddress(xdr.SorobanAuthorizationEntry.fromXDR(asked[0], 'base64').credentials().address().address()).toString()).toBe(co.publicKey());
  expect(r).toEqual({ hash: 'h', value: 7 });
});

test('refuses to send when an auth entry has no signer', async () => {
  const f = fakeServer([Keypair.random().publicKey()]);
  await expect(invoke({ server: f.server, passphrase: Networks.TESTNET, source: Keypair.random() }, f.contract, 'propose', [], []))
    .rejects.toThrow(/no signer for/);
});
```

`services/deal-engine/src/rails/reserves/stellar-vaults.test.ts`:

```ts
import { Keypair } from '@stellar/stellar-sdk';
import { stellarReserveDriver } from './stellar-vaults';

const rail = () => ({
  passphrase: 'Test SDF Network ; September 2015', sponsor: Keypair.random(), treasury: Keypair.random(),
  asset: { contractId: () => 'CASSET' }, soroban: {}, network: 'stellar-testnet',
}) as any;

test('createVault asks the registry for a vault owned by a fresh owner 0, and keeps only that key', async () => {
  const calls: any[] = [];
  const invokeFn = (async (_d: any, contract: string, fn: string, _args: any, signers: Keypair[]) => { calls.push({ contract, fn, signers }); return { hash: 'h', value: 'CVAULT' }; }) as any;
  const readFn = (async (_d: any, _c: string, fn: string) => (fn === 'keys' ? ['GCO', 'GCOLD'] : fn === 'delay' ? 86400 : null)) as any;
  const r = rail();
  const v = await stellarReserveDriver(r, 'CREG', 6, invokeFn, readFn).createVault();
  expect(calls[0]).toMatchObject({ contract: 'CREG', fn: 'create_vault' });
  expect(calls[0].signers.map((k: Keypair) => k.publicKey())).toEqual([r.sponsor.publicKey()]);
  expect(v.address).toBe('CVAULT');
  expect(v.owners.slice(1)).toEqual(['GCO', 'GCOLD']);
  expect(Keypair.fromSecret(v.serverSecret).publicKey()).toBe(v.owners[0]);
});

test('proposeMove signs as owner 0 and passes the co-signer callback', async () => {
  let seen: any;
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[], cosign: any) => { seen = { contract, fn, args, signers, cosign }; return { hash: 'h', value: Buffer.alloc(32, 3) }; }) as any;
  const readFn = (async (_d: any, _c: string, fn: string) => (fn === 'owners' ? ['GOWNER0', 'GCO', 'GCOLD'] : { ready_at: 1000n })) as any;
  const owner0 = Keypair.random();
  const r = await stellarReserveDriver(rail(), 'CREG', 6, invokeFn, readFn)
    .proposeMove({ id: 'v', address: 'CVAULT', status: 'ACTIVE', activeAt: new Date(0), replaces: null }, owner0.secret(), 'GHOT', 5n, '0x' + '01'.repeat(32), 'REFILL');
  expect(seen.contract).toBe('CVAULT');
  expect(seen.fn).toBe('propose');
  expect(seen.signers[0].publicKey()).toBe(owner0.publicKey());
  expect(typeof seen.cosign).toBe('function');
  expect(r.signed).toBe('03'.repeat(32));
});

test('vault balances come back in the rail units, amounts go out in stroops', async () => {
  let sentAmount: any;
  const invokeFn = (async (_d: any, _c: string, _fn: string, args: any[]) => { sentAmount = args[2]; return { hash: 'h', value: null }; }) as any;
  const readFn = (async () => 12_340n) as any;
  const d = stellarReserveDriver(rail(), 'CREG', 6, invokeFn, readFn);
  expect(await d.vaultBalance('CVAULT')).toBe(1_234n);
  await d.park('CVAULT', 5n);
  const { scValToNative } = await import('@stellar/stellar-sdk');
  expect(scValToNative(sentAmount)).toBe(50n);
});
```

Run: `corepack pnpm --filter @settlx/deal-engine exec jest src/rails/soroban.test.ts src/rails/reserves/stellar-vaults.test.ts`
Expected: FAIL.

- [ ] **Step 2: Implement `soroban.ts`**

```ts
import { Address, Contract, Keypair, Operation, TransactionBuilder, authorizeEntry, rpc, scValToNative, xdr, BASE_FEE } from '@stellar/stellar-sdk';

/**
 * Call a Soroban contract with every signature it asks for.
 *
 * Simulate once to learn which addresses must authorise; sign the entries
 * whose address is a local signer; hand the co-signer its own entry (it
 * decodes and checks it before signing); simulate again with the signed
 * entries so resources cover the signature checks; then send and wait.
 * An entry nobody can sign is an error before anything is sent.
 */
export interface InvokeDeps {
  server: Pick<rpc.Server, 'simulateTransaction' | 'sendTransaction' | 'getTransaction' | 'getLatestLedger' | 'getAccount'>;
  passphrase: string;
  source: Keypair;
}

const VALID_FOR_LEDGERS = 60;

export async function invoke(
  d: InvokeDeps, contract: string, fn: string, args: xdr.ScVal[], signers: Keypair[],
  cosign?: (entryXdr: string, validUntilLedger: number) => Promise<string>,
): Promise<{ hash: string; value: any }> {
  const build = async (op: xdr.Operation) => new TransactionBuilder(await d.server.getAccount(d.source.publicKey()),
    { fee: String(Number(BASE_FEE) * 100), networkPassphrase: d.passphrase }).addOperation(op).setTimeout(120).build();
  const call = new Contract(contract).call(fn, ...args);
  const first = await d.server.simulateTransaction(await build(call));
  if (rpc.Api.isSimulationError(first)) throw new Error(`${fn}: ${first.error}`);
  const until = (await d.server.getLatestLedger()).sequence + VALID_FOR_LEDGERS;
  const local = new Map(signers.map((k) => [k.publicKey(), k]));
  const signed: xdr.SorobanAuthorizationEntry[] = [];
  for (const entry of first.result?.auth ?? []) {
    if (entry.credentials().switch().name !== 'sorobanCredentialsAddress') { signed.push(entry); continue; }
    const who = Address.fromScAddress(entry.credentials().address().address()).toString();
    if (who === d.source.publicKey()) { signed.push(entry); continue; } // covered by the envelope signature
    const k = local.get(who);
    if (k) { signed.push(await authorizeEntry(entry, k, until, d.passphrase)); continue; }
    if (!cosign) throw new Error(`${fn}: no signer for ${who}`);
    signed.push(xdr.SorobanAuthorizationEntry.fromXDR(await cosign(entry.toXDR('base64'), until), 'base64'));
  }
  const withAuth = Operation.invokeHostFunction({ func: (call as any).body().invokeHostFunctionOp().hostFunction(), auth: signed });
  const draft = await build(withAuth);
  const second = await d.server.simulateTransaction(draft);
  if (rpc.Api.isSimulationError(second)) throw new Error(`${fn}: ${second.error}`);
  const tx = rpc.assembleTransaction(draft, second).build();
  tx.sign(d.source);
  const sent = await d.server.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error(`${fn}: send failed`);
  for (let i = 0; i < 30; i++) {
    const r = await d.server.getTransaction(sent.hash);
    if (r.status === 'SUCCESS') return { hash: sent.hash, value: r.returnValue ? scValToNative(r.returnValue) : null };
    if (r.status === 'FAILED') throw new Error(`${fn}: transaction ${sent.hash} failed`);
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  throw new Error(`${fn}: transaction ${sent.hash} not confirmed`);
}

export async function readContract(d: InvokeDeps, contract: string, fn: string, args: xdr.ScVal[]): Promise<any> {
  const tx = new TransactionBuilder(await d.server.getAccount(d.source.publicKey()), { fee: BASE_FEE, networkPassphrase: d.passphrase })
    .addOperation(new Contract(contract).call(fn, ...args)).setTimeout(30).build();
  const sim = await d.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${fn}: ${sim.error}`);
  return sim.result ? scValToNative(sim.result.retval) : null;
}
```

In the test's fake, the second simulation returns the same `sim` object; `rpc.assembleTransaction` accepts it because it carries `transactionData` and `minResourceFee`. If `assembleTransaction` rejects the fake, give the fake a `_parsed: true` field or construct it through `rpc.parseRawSimulation`; do not weaken `invoke`.

- [ ] **Step 3: Rewrite the Stellar driver**

`services/deal-engine/src/rails/reserves/stellar-vaults.ts`:

```ts
import { Address, Keypair, nativeToScVal } from '@stellar/stellar-sdk';
import { assetBalance, type StellarRail } from '../stellar';
import { invoke, readContract, type InvokeDeps } from '../soroban';
import { cosignerPost } from './cosigner';
import type { MoveRow, ReserveDriver, VaultRow } from './runner';

/**
 * Reserve vaults on Stellar, custody v2: Soroban vault contracts built by the
 * vault registry, owned by [owner0, cosigner, cold]. The contract enforces
 * the delay, the destination list and one-owner cancel; this service holds
 * owner0 only. Deposits land in the hot wallet (the treasury account) and
 * spare float is parked into vaults with a token transfer.
 */
export function stellarReserveDriver(rail: StellarRail, registry: string, decimals: number, invokeFn = invoke, readFn = readContract): ReserveDriver {
  const d: InvokeDeps = { server: rail.soroban, passphrase: rail.passphrase, source: rail.sponsor };
  const sac = rail.asset.contractId(rail.passphrase);
  const addr = (s: string) => new Address(s).toScVal();
  // The token contract counts in stroops (7 decimals); the planner and the
  // database count in the rail's units (`decimals`). Convert at this edge only.
  const scale = 10n ** BigInt(7 - decimals);
  const i128 = (n: bigint) => nativeToScVal(n * scale, { type: 'i128' });
  const fromStroops = (v: unknown) => BigInt((v as bigint | number | null) ?? 0) / scale;
  const bytes32 = (hex: string) => nativeToScVal(Buffer.from(hex.replace(/^0x/, ''), 'hex'));

  return {
    network: 'stellar-testnet',
    oneOutflowPerVault: false,
    hotAddress: () => rail.treasury.publicKey(),
    hotBalance: () => assetBalance(rail, rail.treasury.publicKey(), decimals),
    inflowBalance: async () => 0n,
    vaultBalance: async (address) => fromStroops(await readFn(d, sac, 'balance', [addr(address)])),

    async createVault() {
      const owner0 = Keypair.random();
      const salt = Keypair.random().rawPublicKey().toString('hex');
      const { value } = await invokeFn(d, registry, 'create_vault', [addr(rail.sponsor.publicKey()), addr(owner0.publicKey()), bytes32(salt)], [rail.sponsor]);
      const [cosigner, cold] = (await readFn(d, registry, 'keys', [])) as [string, string];
      const delay = Number(await readFn(d, registry, 'delay', []));
      return { address: String(value), owners: [owner0.publicKey(), cosigner, cold], serverSecret: owner0.secret(), activeAt: new Date(Date.now() + delay * 1000) };
    },

    async sweep() { throw new Error('Stellar deposits land in the hot wallet; nothing to sweep'); },

    park: async (vault, amount) => (await invokeFn(d, sac, 'transfer',
      [addr(rail.treasury.publicKey()), addr(vault), i128(amount)], [rail.treasury])).hash,

    async proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason']) {
      const owner0 = Keypair.fromSecret(serverSecret);
      const [, cosigner] = (await readFn(d, vault.address, 'owners', [])) as string[];
      const { hash, value } = await invokeFn(d, vault.address, 'propose',
        [addr(owner0.publicKey()), addr(cosigner), addr(to), i128(amount), bytes32(ref)], [owner0],
        async (entry, validUntilLedger) => (await cosignerPost<{ entry: string }>('/v1/stellar/authorize', { entry, validUntilLedger, reason })).entry);
      const id = Buffer.from(value as Buffer).toString('hex');
      const p = await readFn(d, vault.address, 'pending', [bytes32(id)]);
      return { readyAt: new Date(Number(p?.ready_at ?? 0) * 1000), signed: id, tx: hash };
    },

    async executeMove(vault: VaultRow, move: MoveRow) {
      const id = move.signed;
      if (!id) throw new Error('move has no transfer id');
      if (await readFn(d, vault.address, 'spent', [bytes32(id)])) return `already-done:${id}`;
      return (await invokeFn(d, vault.address, 'execute', [bytes32(id)], [])).hash;
    },

    async retire(vault: VaultRow) {
      await invokeFn(d, registry, 'retire_vault', [addr(rail.sponsor.publicKey()), addr(vault.address)], [rail.sponsor]);
    },
  };
}
```

`move.signed` now carries the vault's transfer id (hex) for Stellar moves; the column keeps its name.

In `stellar.ts`, add to `StellarRail`: `soroban: rpc.Server;` built from `process.env.RAILS_STELLAR_SOROBAN_RPC ?? 'https://soroban-testnet.stellar.org'`. In `index.ts`:

```ts
  const stellar = stellarRail();
  const stellarRegistry = process.env.RAILS_STELLAR_REGISTRY;
  if (stellar && stellarRegistry) out.push(stellarReserveDriver(stellar, stellarRegistry, decimals));
```

and delete `cancelStellarMove` (guardians cancel from their own wallets).

Update `e2e-rotation.ts` to the new driver signatures (it calls `reserveDrivers(decimals)` and `reservesPass`; only its store fake, if any, changes — mirror Task 10's store shape).

- [ ] **Step 4: Run every reserve test and the typecheck**

Run:

```bash
corepack pnpm --filter @settlx/deal-engine exec jest src/rails
corepack pnpm --filter @settlx/deal-engine typecheck
```

Expected: all PASS; typecheck clean.

- [ ] **Step 5: Commit Tasks 10–12 together**

```bash
git add services/deal-engine/package.json pnpm-lock.yaml \
  services/deal-engine/src/rails/reserves/delay.ts services/deal-engine/src/rails/reserves/delay.test.ts \
  services/deal-engine/src/rails/reserves/cosigner.ts services/deal-engine/src/rails/reserves/cosigner.test.ts \
  services/deal-engine/src/rails/reserves/runner.ts services/deal-engine/src/rails/reserves/runner.test.ts \
  services/deal-engine/src/rails/reserves/index.ts services/deal-engine/src/rails/reserves/sepolia-vaults.ts \
  services/deal-engine/src/rails/reserves/sepolia-vaults.test.ts services/deal-engine/src/rails/reserves/stellar-vaults.ts \
  services/deal-engine/src/rails/reserves/stellar-vaults.test.ts services/deal-engine/src/rails/reserves/e2e-rotation.ts \
  services/deal-engine/src/rails/reserves/abi services/deal-engine/src/rails/soroban.ts services/deal-engine/src/rails/soroban.test.ts \
  services/deal-engine/src/rails/sepolia.ts services/deal-engine/src/rails/stellar.ts services/deal-engine/src/deal.repository.ts \
  services/deal-engine/src/db/schema.ts
git rm services/deal-engine/src/rails/reserves/ReserveVault.json services/deal-engine/src/rails/reserves/migrate-sepolia.ts
git commit -m "Reserves keep one owner key per vault: the co-signer signs the second, the cold key cancels, and Stellar vaults are contracts"
```

---

### Task 13 (SettlX): deploy the Stellar custody contracts

**Files:**
- Create: `services/deal-engine/src/rails/reserves/deploy-stellar-custody.ts`
- Modify: `services/deal-engine/package.json` (script `custody:stellar:deploy`)

**Interfaces:**
- Consumes: wasm from Tasks 5–6, `invoke` (Task 12), `vaultDelaySecs` (Task 10).
- Produces: prints `RAILS_STELLAR_REGISTRY=<C...>` and writes `custody-stellar.json` (`{ registry, vaultWasmHash, admin, cosigner, cold, hot, guardians, delay }`).

- [ ] **Step 1: Write the script**

```ts
import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Address, Keypair, Operation, TransactionBuilder, rpc, nativeToScVal, BASE_FEE, hash } from '@stellar/stellar-sdk';
import { stellarRail } from '../stellar';
import { invoke } from '../soroban';
import { vaultDelaySecs } from './delay';

/**
 * Deploy the Stellar custody contracts once.
 *
 *   CUSTODY_ADMIN=G...(multisig account of the named key holders)
 *   COSIGNER=G... (from the co-signer's GET /v1/keys)  COLD=G... (hardware)
 *   GUARDIANS=G...,G...  [WASM_DIR=../../contracts/target/wasm32v1-none/release]
 *   corepack pnpm --filter @settlx/deal-engine custody:stellar:deploy
 *
 * The sponsor key pays and becomes the registry's creator. The registry's
 * admin is the multisig: guardians and creators are added by it, so this
 * script prints the two admin transactions for the key holders to sign in
 * Stellar Lab rather than signing them itself.
 */
async function main() {
  const rail = stellarRail();
  if (!rail) throw new Error('no Stellar rail configured');
  const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
  const dir = process.env.WASM_DIR ?? join(__dirname, '../../../../../contracts/target/wasm32v1-none/release');
  const d = { server: rail.soroban, passphrase: rail.passphrase, source: rail.sponsor };
  const upload = async (file: string) => {
    const wasm = readFileSync(join(dir, file));
    const acct = await rail.soroban.getAccount(rail.sponsor.publicKey());
    const tx = new TransactionBuilder(acct, { fee: String(Number(BASE_FEE) * 100), networkPassphrase: rail.passphrase })
      .addOperation(Operation.uploadContractWasm({ wasm })).setTimeout(120).build();
    const sim = await rail.soroban.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    const ready = rpc.assembleTransaction(tx, sim).build();
    ready.sign(rail.sponsor);
    await rail.soroban.sendTransaction(ready);
    return hash(wasm);
  };
  const vaultHash = await upload('reserve_vault.wasm');
  const regHash = await upload('vault_registry.wasm');
  const delay = vaultDelaySecs('stellar-testnet');
  const acct = await rail.soroban.getAccount(rail.sponsor.publicKey());
  const salt = Keypair.random().rawPublicKey();
  const deploy = new TransactionBuilder(acct, { fee: String(Number(BASE_FEE) * 100), networkPassphrase: rail.passphrase })
    .addOperation(Operation.createCustomContract({
      address: new Address(rail.sponsor.publicKey()), wasmHash: regHash, salt,
      constructorArgs: [
        new Address(need('CUSTODY_ADMIN')).toScVal(), nativeToScVal(delay, { type: 'u64' }), nativeToScVal(vaultHash),
        new Address(rail.asset.contractId(rail.passphrase)).toScVal(),
        new Address(need('COSIGNER')).toScVal(), new Address(need('COLD')).toScVal(),
        new Address(rail.treasury.publicKey()).toScVal(),
      ],
    })).setTimeout(120).build();
  const sim = await rail.soroban.simulateTransaction(deploy);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const ready = rpc.assembleTransaction(deploy, sim).build();
  ready.sign(rail.sponsor);
  const sent = await rail.soroban.sendTransaction(ready);
  let registry = '';
  for (let i = 0; i < 30 && !registry; i++) {
    const r = await rail.soroban.getTransaction(sent.hash);
    if (r.status === 'SUCCESS') registry = Address.fromScVal(r.returnValue!).toString();
    else if (r.status === 'FAILED') throw new Error('registry deploy failed');
    else await new Promise((ok) => setTimeout(ok, 2000));
  }
  const guardians = need('GUARDIANS').split(',').map((s) => s.trim());
  writeFileSync('custody-stellar.json', JSON.stringify({
    registry, vaultWasmHash: vaultHash.toString('hex'), admin: need('CUSTODY_ADMIN'), cosigner: need('COSIGNER'),
    cold: need('COLD'), hot: rail.treasury.publicKey(), guardians, delay,
  }, null, 2));
  console.log(`RAILS_STELLAR_REGISTRY=${registry}`);
  console.log('Admin calls for the key holders (Stellar Lab, signed by the CUSTODY_ADMIN multisig):');
  console.log(`  add_creator(${rail.sponsor.publicKey()})`);
  for (const g of guardians) console.log(`  add_guardian(${g})`);
  void invoke;
}

main().catch((e) => { console.error(e); process.exit(1); });
```

Add to `package.json` scripts: `"custody:stellar:deploy": "dotenv -e .env -- tsx src/rails/reserves/deploy-stellar-custody.ts"` and `"custody:check": "dotenv -e .env -- tsx src/rails/reserves/custody-check.ts"` (the latter is created in Task 14).

- [ ] **Step 2: Rehearse on a fresh testnet account**

Build the wasm (`cd contracts && cargo build -p reserve-vault -p vault-registry --target wasm32v1-none --release`), then run the script with a throwaway sponsor funded by Friendbot and throwaway G keys for every role:

Run: `corepack pnpm --filter @settlx/deal-engine custody:stellar:deploy`
Expected: prints `RAILS_STELLAR_REGISTRY=C...` and writes `custody-stellar.json`; `stellar contract invoke --id <C...> -- delay` (or a `readContract` one-liner) returns the configured delay.

- [ ] **Step 3: Commit**

```bash
git add services/deal-engine/src/rails/reserves/deploy-stellar-custody.ts services/deal-engine/package.json
git commit -m "Deploy the Stellar custody contracts: registry with the multisig as admin, vault wasm by hash"
```

---

### Task 14 (SettlX): custody check

**Files:**
- Create: `services/deal-engine/src/rails/reserves/custody-check.ts`
- Test: `services/deal-engine/src/rails/reserves/custody-check.test.ts`

**Interfaces:**
- Produces:

```ts
export interface CustodyFacts {
  network: string;
  requiredDelay: number;
  registryDelay: number;
  adminHolders: string[];          // who holds DEFAULT_ADMIN on registry/factory/escrow/payout (EVM) or registry admin (Stellar)
  expectedAdmin: string;
  operatorHasAdmin: boolean;
  guardians: number;
  cosigner: string; cold: string;
  vaults: { address: string; status: string; owners: string[]; delay: number; listed: boolean; keysInDb: number }[];
  legacyKeysInDb: number;          // rail_vault_keys rows for RETIRED vaults
  legacyTreasuryBalance: bigint;   // 0n where none
  governanceKeyInEnv: boolean;
  maxPayout?: bigint; hotCeiling?: bigint;
}
export function evaluate(f: CustodyFacts): string[];   // empty = all invariants hold
```

- [ ] **Step 1: Write the failing test**

```ts
import { evaluate, type CustodyFacts } from './custody-check';

const good = (): CustodyFacts => ({
  network: 'ethereum-sepolia', requiredDelay: 86400, registryDelay: 86400,
  adminHolders: ['0xSAFE'], expectedAdmin: '0xSAFE', operatorHasAdmin: false, guardians: 2,
  cosigner: '0xCO', cold: '0xCOLD',
  vaults: [{ address: '0xV', status: 'ACTIVE', owners: ['0xS', '0xCO', '0xCOLD'], delay: 86400, listed: true, keysInDb: 1 }],
  legacyKeysInDb: 0, legacyTreasuryBalance: 0n, governanceKeyInEnv: false, maxPayout: 10n, hotCeiling: 100n,
});

test('a correct deployment has no findings', () => {
  expect(evaluate(good())).toEqual([]);
});

test.each<[string, (f: CustodyFacts) => void, RegExp]>([
  ['short registry delay', (f) => { f.registryDelay = 300; }, /registry delay/],
  ['short vault delay', (f) => { f.vaults[0].delay = 300; }, /vault 0xV delay/],
  ['two keys in the database', (f) => { f.vaults[0].keysInDb = 2; }, /0xV.*keys in the database/],
  ['wrong owner 1', (f) => { f.vaults[0].owners[1] = '0xX'; }, /0xV.*co-signer/],
  ['wrong owner 2', (f) => { f.vaults[0].owners[2] = '0xX'; }, /0xV.*cold/],
  ['admin not the multisig', (f) => { f.adminHolders = ['0xSAFE', '0xEOA']; }, /admin/],
  ['operator is admin', (f) => { f.operatorHasAdmin = true; }, /operator/],
  ['one guardian', (f) => { f.guardians = 1; }, /guardian/],
  ['legacy keys left', (f) => { f.legacyKeysInDb = 3; }, /legacy/],
  ['treasury not empty', (f) => { f.legacyTreasuryBalance = 5n; }, /Treasury/],
  ['governance key still in env', (f) => { f.governanceKeyInEnv = true; }, /governance/],
  ['payout cap above the hot ceiling', (f) => { f.maxPayout = 1000n; }, /maxPayout/],
])('flags %s', (_n, mutate, re) => {
  const f = good(); mutate(f);
  expect(evaluate(f).join('\n')).toMatch(re);
});
```

Run: `corepack pnpm --filter @settlx/deal-engine exec jest src/rails/reserves/custody-check.test.ts`
Expected: FAIL.

- [ ] **Step 2: Implement `evaluate` and the reader**

```ts
import 'dotenv/config';
import { ethers } from 'ethers';
import { Address } from '@stellar/stellar-sdk';
import { DealRepository } from '../../deal.repository';
import { sepoliaRail } from '../sepolia';
import { stellarRail } from '../stellar';
import { readContract } from '../soroban';
import { vaultDelaySecs } from './delay';

export interface CustodyFacts {
  network: string; requiredDelay: number; registryDelay: number;
  adminHolders: string[]; expectedAdmin: string; operatorHasAdmin: boolean; guardians: number;
  cosigner: string; cold: string;
  vaults: { address: string; status: string; owners: string[]; delay: number; listed: boolean; keysInDb: number }[];
  legacyKeysInDb: number; legacyTreasuryBalance: bigint; governanceKeyInEnv: boolean;
  maxPayout?: bigint; hotCeiling?: bigint;
}

/** Every custody invariant from the audit (R-01..R-05, R-08) as a sentence when it fails. */
export function evaluate(f: CustodyFacts): string[] {
  const out: string[] = [];
  const n = f.network;
  if (f.registryDelay < f.requiredDelay) out.push(`${n}: registry delay ${f.registryDelay}s < ${f.requiredDelay}s`);
  if (f.adminHolders.length !== 1 || f.adminHolders[0] !== f.expectedAdmin) out.push(`${n}: admin is ${f.adminHolders.join(', ')}, expected only ${f.expectedAdmin}`);
  if (f.operatorHasAdmin) out.push(`${n}: the operator key holds an admin role`);
  if (f.guardians < 2) out.push(`${n}: ${f.guardians} guardian(s); at least 2 required`);
  for (const v of f.vaults.filter((x) => x.status !== 'RETIRED')) {
    if (v.delay < f.requiredDelay) out.push(`${n}: vault ${v.address} delay ${v.delay}s < ${f.requiredDelay}s`);
    if (v.keysInDb > 1) out.push(`${n}: vault ${v.address} has ${v.keysInDb} keys in the database (max 1)`);
    if (v.owners[1] !== f.cosigner) out.push(`${n}: vault ${v.address} owner 1 is not the co-signer`);
    if (v.owners[2] !== f.cold) out.push(`${n}: vault ${v.address} owner 2 is not the cold key`);
    if (!v.listed && v.status === 'ACTIVE') out.push(`${n}: vault ${v.address} is ACTIVE but not listed`);
  }
  if (f.legacyKeysInDb > 0) out.push(`${n}: ${f.legacyKeysInDb} legacy vault key row(s) still in the database`);
  if (f.legacyTreasuryBalance > 0n) out.push(`${n}: legacy Treasury still holds ${f.legacyTreasuryBalance}`);
  if (f.governanceKeyInEnv) out.push(`${n}: RAILS_SEPOLIA_GOVERNANCE_KEY is still in the environment`);
  if (f.maxPayout !== undefined && f.hotCeiling !== undefined && f.maxPayout > f.hotCeiling) out.push(`${n}: maxPayout ${f.maxPayout} exceeds the hot ceiling ${f.hotCeiling}`);
  return out;
}
```

Add to `deal.repository.ts`:

```ts
  async railVaultKeyCount(vaultId: string): Promise<number> {
    const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.railVaultKeys).where(eq(schema.railVaultKeys.vaultId, vaultId));
    return r?.n ?? 0;
  }
```

Then the reader and entry point, at the end of `custody-check.ts`:

```ts
const HAS_ROLE = ['function hasRole(bytes32,address) view returns (bool)', 'function GUARDIAN_ROLE() view returns (bytes32)'];
const VAULT = ['function owner0() view returns (address)', 'function owner1() view returns (address)', 'function owner2() view returns (address)', 'function delay() view returns (uint64)'];
const list = (k: string) => (process.env[k] ?? '').split(',').map((s) => s.trim()).filter(Boolean);

async function sepoliaFacts(repo: DealRepository): Promise<CustodyFacts | null> {
  const rail = sepoliaRail();
  const env = process.env;
  if (!rail || !env.RAILS_SEPOLIA_REGISTRY || !env.RAILS_SEPOLIA_FACTORY) return null;
  const p = rail.provider;
  const registry = new ethers.Contract(env.RAILS_SEPOLIA_REGISTRY, [...HAS_ROLE, 'function delay() view returns (uint64)', 'function isVault(address) view returns (bool)'], p);
  const factory = new ethers.Contract(env.RAILS_SEPOLIA_FACTORY, [...HAS_ROLE, 'function cosigner() view returns (address)', 'function cold() view returns (address)'], p);
  const escrow = new ethers.Contract(env.RAILS_SEPOLIA_ESCROW!, HAS_ROLE, p);
  const payout = new ethers.Contract(env.RAILS_SEPOLIA_PAYOUT!, [...HAS_ROLE, 'function maxPayout() view returns (uint256)'], p);
  const operator = await rail.operator.getAddress();
  const candidates = [env.CUSTODY_ADMIN!, operator, ...list('RAILS_SEPOLIA_LEGACY_DEPLOYER')].filter(Boolean);
  const holders = new Set<string>();
  for (const c of [registry, factory, escrow, payout]) {
    for (const a of candidates) if (await c.hasRole(ethers.ZeroHash, a)) holders.add(a);
  }
  const guardianRole = await registry.GUARDIAN_ROLE();
  let guardians = 0;
  for (const g of list('CUSTODY_GUARDIANS')) if (await registry.hasRole(guardianRole, g)) guardians++;
  const rows = await repo.railVaults('ethereum-sepolia');
  const vaults = [];
  let legacyKeys = 0;
  for (const v of rows) {
    const keysInDb = await repo.railVaultKeyCount(v.id);
    if (v.status === 'RETIRED') { legacyKeys += keysInDb; continue; }
    const c = new ethers.Contract(v.address, VAULT, p);
    vaults.push({ address: v.address, status: v.status, owners: [await c.owner0(), await c.owner1(), await c.owner2()],
      delay: Number(await c.delay()), listed: await registry.isVault(v.address), keysInDb });
  }
  const legacyTreasury = env.RAILS_SEPOLIA_LEGACY_TREASURY;
  return {
    network: 'ethereum-sepolia', requiredDelay: vaultDelaySecs('ethereum-sepolia'), registryDelay: Number(await registry.delay()),
    adminHolders: [...holders], expectedAdmin: env.CUSTODY_ADMIN!, operatorHasAdmin: holders.has(operator), guardians,
    cosigner: await factory.cosigner(), cold: await factory.cold(), vaults, legacyKeysInDb: legacyKeys,
    legacyTreasuryBalance: legacyTreasury ? ((await rail.token.balanceOf(legacyTreasury)) as bigint) : 0n,
    governanceKeyInEnv: Boolean(env.RAILS_SEPOLIA_GOVERNANCE_KEY),
    maxPayout: (await payout.maxPayout()) as bigint,
    hotCeiling: env.RAILS_SEPOLIA_HOT_CEILING ? ethers.parseUnits(env.RAILS_SEPOLIA_HOT_CEILING, 6) : undefined,
  };
}

async function stellarFacts(repo: DealRepository): Promise<CustodyFacts | null> {
  const rail = stellarRail();
  const registry = process.env.RAILS_STELLAR_REGISTRY;
  if (!rail || !registry) return null;
  const d = { server: rail.soroban, passphrase: rail.passphrase, source: rail.sponsor };
  const a = (s: string) => new Address(s).toScVal();
  const [cosigner, cold] = (await readContract(d, registry, 'keys', [])) as [string, string];
  let guardians = 0;
  for (const g of list('CUSTODY_STELLAR_GUARDIANS')) if (await readContract(d, registry, 'is_guardian', [a(g)])) guardians++;
  const rows = await repo.railVaults('stellar-testnet');
  const vaults = [];
  let legacyKeys = 0;
  for (const v of rows) {
    const keysInDb = await repo.railVaultKeyCount(v.id);
    if (v.status === 'RETIRED') { legacyKeys += keysInDb; continue; }
    vaults.push({ address: v.address, status: v.status, owners: (await readContract(d, v.address, 'owners', [])) as string[],
      delay: Number(await readContract(d, v.address, 'delay', [])), listed: Boolean(await readContract(d, registry, 'is_vault', [a(v.address)])), keysInDb });
  }
  return {
    network: 'stellar-testnet', requiredDelay: vaultDelaySecs('stellar-testnet'), registryDelay: Number(await readContract(d, registry, 'delay', [])),
    adminHolders: [String(await readContract(d, registry, 'admin', []))], expectedAdmin: process.env.CUSTODY_STELLAR_ADMIN!,
    operatorHasAdmin: false, guardians, cosigner, cold, vaults, legacyKeysInDb: legacyKeys, legacyTreasuryBalance: 0n,
    governanceKeyInEnv: false,
  };
}

async function main() {
  const repo = new DealRepository();
  let failed = false;
  for (const f of [await sepoliaFacts(repo), await stellarFacts(repo)]) {
    if (!f) continue;
    const findings = evaluate(f);
    console.log(`${f.network}: ${findings.length ? `${findings.length} finding(s)` : 'all custody invariants hold'}`);
    for (const x of findings) console.log(`  - ${x}`);
    failed ||= findings.length > 0;
  }
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(2); });
```

`sql`, `eq` and `schema` are already imported in `deal.repository.ts`. Add `CUSTODY_ADMIN`, `CUSTODY_GUARDIANS`, `CUSTODY_STELLAR_ADMIN`, `CUSTODY_STELLAR_GUARDIANS`, `RAILS_SEPOLIA_HOT_CEILING` and, during the migration window only, `RAILS_SEPOLIA_LEGACY_DEPLOYER` / `RAILS_SEPOLIA_LEGACY_TREASURY` to `.env.example` with comments.

- [ ] **Step 3: Run**

Run: `corepack pnpm --filter @settlx/deal-engine exec jest src/rails/reserves/custody-check.test.ts`
Expected: 13 PASS.

- [ ] **Step 4: Commit**

```bash
git add services/deal-engine/src/rails/reserves/custody-check.ts services/deal-engine/src/rails/reserves/custody-check.test.ts services/deal-engine/src/deal.repository.ts
git commit -m "Custody check: every vault co-owned by the co-signer and the cold key, one key here at most, a day's delay, the multisig as sole admin"
```

---

### Task 15 (SettlX + private blockchain): migrate the reserves and retire the Treasury

**Files:**
- Create: `services/deal-engine/src/rails/reserves/migrate-custody-v2.ts`
- Modify: `services/deal-engine/package.json` (script `custody:migrate`)

**Interfaces:**
- Consumes: everything above; legacy env (`RAILS_SEPOLIA_GOVERNANCE_KEY`, the old registry `RAILS_SEPOLIA_LEGACY_REGISTRY`, the old payout `RAILS_SEPOLIA_LEGACY_PAYOUT`, the old Treasury `RAILS_SEPOLIA_LEGACY_TREASURY`, `DEPLOYER_KEY_FILE`), `repo.legacyRailVaultSecrets`.
- Produces: a resumable script with a state file `migrate-custody-v2.state.json` (next to `.env`); each run does whatever phase is due and prints what it waits for.

**Prerequisites (manual, before any step here; recorded in the runbook, Task 16):**
1. The co-signer host is running (Task 9), reachable from the deal-engine only over the private network, with its `GET /v1/keys` addresses noted.
2. The cold key and guardian hardware wallets exist; their addresses are noted.
3. A Safe on Sepolia (threshold 2, owners = the named key holders) is created at app.safe.global; a Stellar multisig admin account (thresholds 2/2/2, signers = the named key holders, master weight 0) is created in Stellar Lab.
4. Task 4's `deploy-custody-v2.ts` has run against Sepolia with `OPERATOR` = the deal-engine's `RAILS_SEPOLIA_KEY` address, and Task 13's script against Stellar testnet; the Safe and the Stellar admin have executed `add_creator` / `add_guardian`.
5. The deal-engine is stopped (`sudo systemctl stop settlx-deal-engine`).

- [ ] **Step 1: Write the script**

```ts
import 'dotenv/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { Address, Keypair, Operation, TransactionBuilder, nativeToScVal, BASE_FEE } from '@stellar/stellar-sdk';
import { DealRepository } from '../../deal.repository';
import { sepoliaRail } from '../sepolia';
import { stellarRail } from '../stellar';
import { reserveDrivers } from './index';

/**
 * ONE-OFF: move every reserve onto custody v2, then retire the old set.
 *
 * Run it, read what it says it waits for, run it again later. Each phase is
 * recorded in migrate-custody-v2.state.json before the next starts, so a run
 * that dies is simply repeated.
 *
 *   phase 1  open one v2 vault per old active vault (factory / registry)
 *   phase 2  list those v2 vaults in the OLD Sepolia registry (old governance key) -- waits its delay
 *   phase 3  each old Sepolia vault proposes its whole balance to its v2 vault (two legacy keys, last use)
 *            the old payout float is drained to a v2 vault (old governance key)
 *            the old Treasury proposes its whole balance to a v2 vault (deployer key) -- waits 24 h
 *            the old Stellar vault pays its whole balance to its v2 vault contract (two legacy keys, last use)
 *   phase 4  execute what is due; mark old vaults RETIRED
 *   phase 5  delete every legacy key row; pause and renounce on every old contract
 */
type State = { phase: number; newVaults: Record<string, string>; treasuryId?: string; done: string[] };
const STATE = join(__dirname, '..', '..', '..', 'migrate-custody-v2.state.json');
const load = (): State => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { phase: 1, newVaults: {}, done: [] });
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 2));

const OLD_REGISTRY = ['function announce(address who, uint8 kind)', 'function delay() view returns (uint64)', 'function isDestination(address) view returns (bool)', 'function remove(address who)'];
const OLD_VAULT = ['function propose(address,uint256,bytes32,bytes,bytes) returns (bytes32)', 'function execute(bytes32)', 'function transferId(address,uint256,bytes32) view returns (bytes32)', 'function pending(bytes32) view returns (address to, uint256 amount, uint64 readyAt)', 'function spent(bytes32) view returns (bool)'];
const OLD_PAYOUT = ['function drain(address to, uint256 amount)', 'function pause()', 'function renounceRole(bytes32,address)', 'function hasRole(bytes32,address) view returns (bool)', 'function PAYER_ROLE() view returns (bytes32)', 'function FUNDER_ROLE() view returns (bytes32)', 'function PAUSER_ROLE() view returns (bytes32)'];
const TREASURY = ['function propose(address token, address to, uint256 amount, uint256 salt) returns (bytes32)', 'function execute(bytes32 id)', 'function pending(bytes32) view returns (address token, address to, uint256 amount, uint64 readyAt)', 'function withdrawalId(address,address,uint256,uint256) view returns (bytes32)', 'function pause()', 'function renounceRole(bytes32,address)', 'function EXECUTOR_ROLE() view returns (bytes32)', 'function PAUSER_ROLE() view returns (bytes32)'];
const ESCROW = ['function pause()', 'function renounceRole(bytes32,address)', 'function SWEEPER_ROLE() view returns (bytes32)', 'function PAUSER_ROLE() view returns (bytes32)'];

async function main() {
  const s = load();
  const repo = new DealRepository();
  const sepolia = sepoliaRail()!;
  const stellar = stellarRail()!;
  const decimals = 6;
  const drivers = reserveDrivers(decimals);
  const sDrv = drivers.find((d) => d.network === 'ethereum-sepolia')!;
  const xDrv = drivers.find((d) => d.network === 'stellar-testnet')!;
  const gov = new ethers.Wallet(process.env.RAILS_SEPOLIA_GOVERNANCE_KEY!, sepolia.provider);
  const deployer = new ethers.Wallet(readFileSync(process.env.DEPLOYER_KEY_FILE!, 'utf8').trim(), sepolia.provider);
  const oldReg = new ethers.Contract(process.env.RAILS_SEPOLIA_LEGACY_REGISTRY!, OLD_REGISTRY, gov);
  const oldPayout = new ethers.Contract(process.env.RAILS_SEPOLIA_LEGACY_PAYOUT!, OLD_PAYOUT, gov);
  const treasury = new ethers.Contract(process.env.RAILS_SEPOLIA_LEGACY_TREASURY!, TREASURY, deployer);
  const legacy = async (network: string) => (await repo.railVaults(network)).filter((v) => v.status !== 'RETIRED' && (v.owners as string[]).length === 3 && !(v.id in s.newVaults) && !Object.values(s.newVaults).includes(v.id));

  if (s.phase === 1) {
    for (const [drv, network] of [[sDrv, 'ethereum-sepolia'], [xDrv, 'stellar-testnet']] as const) {
      for (const old of await legacy(network)) {
        const nv = await drv.createVault();
        const id = await repo.addRailVault({ network, ...nv, replaces: old.id });
        await repo.setRailVaultStatus(old.id, 'ROTATING');
        s.newVaults[old.id] = id;
        save(s);
        console.log(`${network}: v2 vault ${nv.address} replaces ${old.address}`);
      }
    }
    s.phase = 2; save(s);
  }

  if (s.phase === 2) {
    for (const [oldId, newId] of Object.entries(s.newVaults)) {
      const nv = (await repo.railVaults('ethereum-sepolia')).find((v) => v.id === newId);
      if (!nv || s.done.includes(`listed:${newId}`)) continue;
      await (await oldReg.announce(nv.address, 1)).wait();
      s.done.push(`listed:${newId}`); save(s);
      void oldId;
    }
    const wait = Number(await oldReg.delay());
    s.phase = 3; save(s);
    console.log(`listed in the old registry; run again after ${wait}s`);
    return;
  }

  if (s.phase === 3) {
    const sepVaults = await repo.railVaults('ethereum-sepolia');
    const firstNew = sepVaults.find((v) => Object.values(s.newVaults).includes(v.id))!;
    if (!(await oldReg.isDestination(firstNew.address))) { console.log('old registry delay not over yet'); return; }
    for (const old of sepVaults.filter((v) => v.id in s.newVaults)) {
      if (s.done.includes(`proposed:${old.id}`)) continue;
      const target = sepVaults.find((v) => v.id === s.newVaults[old.id])!;
      const keys = await repo.legacyRailVaultSecrets(old.id);
      const amount = (await sepolia.token.balanceOf(old.address)) as bigint;
      if (amount > 0n) {
        const salt = ethers.hexlify(ethers.randomBytes(32));
        const domain = { name: 'SettlX reserve vault', version: '1', chainId: sepolia.chainId, verifyingContract: old.address };
        const types = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };
        const [a, b] = await Promise.all(keys.slice(0, 2).map((k) => new ethers.Wallet(k).signTypedData(domain, types, { to: target.address, amount, salt })));
        const v = new ethers.Contract(old.address, OLD_VAULT, gov);
        await (await v.propose(target.address, amount, salt, a, b)).wait();
        await repo.addRailVaultMove({ id: crypto.randomUUID(), network: 'ethereum-sepolia', fromVault: old.id, toAddress: target.address, toVault: target.id,
          amount: amount.toString(), reason: 'ROTATION', status: 'PROPOSED', readyAt: new Date(Date.now() + 3600_000), ref: salt, signed: null });
      }
      s.done.push(`proposed:${old.id}`); save(s);
    }
    if (!s.done.includes('payout-drained')) {
      const float = (await sepolia.token.balanceOf(await oldPayout.getAddress())) as bigint;
      if (float > 0n) await (await oldPayout.drain(firstNew.address, float)).wait();
      s.done.push('payout-drained'); save(s);
    }
    if (!s.treasuryId) {
      const bal = (await sepolia.token.balanceOf(await treasury.getAddress())) as bigint;
      if (bal > 0n) {
        const salt = BigInt(ethers.hexlify(ethers.randomBytes(16)));
        const token = await sepolia.token.getAddress();
        await (await treasury.propose(token, firstNew.address, bal, salt)).wait();
        s.treasuryId = await treasury.withdrawalId(token, firstNew.address, bal, salt);
      } else s.treasuryId = 'empty';
      save(s);
    }
    for (const old of (await repo.railVaults('stellar-testnet')).filter((v) => v.id in s.newVaults)) {
      if (s.done.includes(`paid:${old.id}`)) continue;
      const target = (await repo.railVaults('stellar-testnet')).find((v) => v.id === s.newVaults[old.id])!;
      const keys = (await repo.legacyRailVaultSecrets(old.id)).map((k) => Keypair.fromSecret(k));
      const amount = await xDrv.vaultBalance(old.address);
      if (amount > 0n) {
        const acct = await stellar.horizon.loadAccount(old.address);
        const sac = stellar.asset.contractId(stellar.passphrase);
        const tx = new TransactionBuilder(acct, { fee: String(Number(BASE_FEE) * 100), networkPassphrase: stellar.passphrase })
          .addOperation(Operation.invokeContractFunction({ contract: sac, function: 'transfer',
            // vaultBalance is in rail units; the token contract counts stroops.
            args: [new Address(old.address).toScVal(), new Address(target.address).toScVal(), nativeToScVal(amount * 10n ** BigInt(7 - decimals), { type: 'i128' })] }))
          .setTimeout(120).build();
        const sim = await stellar.soroban.simulateTransaction(tx);
        const ready = (await import('@stellar/stellar-sdk')).rpc.assembleTransaction(tx, sim as any).build();
        ready.sign(keys[0], keys[1]);
        await stellar.soroban.sendTransaction(ready);
      }
      await repo.setRailVaultStatus(old.id, 'RETIRED');
      s.done.push(`paid:${old.id}`); save(s);
    }
    s.phase = 4; save(s);
    console.log('proposed; run again after the old vault delay, and again after 24 h for the Treasury');
    return;
  }

  if (s.phase === 4) {
    let waiting = false;
    for (const m of await repo.railVaultMoves('ethereum-sepolia', 'PROPOSED')) {
      const old = (await repo.railVaults('ethereum-sepolia')).find((v) => v.id === m.fromVault);
      if (!old || !(old.id in s.newVaults)) continue;
      const v = new ethers.Contract(old.address, OLD_VAULT, gov);
      const id = await v.transferId(m.toAddress, BigInt(m.amount), m.ref);
      if (await v.spent(id)) { await repo.setRailVaultMove(m.id, { status: 'EXECUTED' } as any); continue; }
      const p = await v.pending(id);
      if (BigInt(p.readyAt) > BigInt(Math.floor(Date.now() / 1000))) { waiting = true; continue; }
      await (await v.execute(id)).wait();
      await repo.setRailVaultMove(m.id, { status: 'EXECUTED' } as any);
      await repo.setRailVaultStatus(old.id, 'RETIRED');
    }
    if (s.treasuryId && s.treasuryId !== 'empty' && !s.done.includes('treasury-executed')) {
      const p = await treasury.pending(s.treasuryId);
      if (BigInt(p.readyAt) > BigInt(Math.floor(Date.now() / 1000))) waiting = true;
      else { await (await treasury.execute(s.treasuryId)).wait(); s.done.push('treasury-executed'); save(s); }
    }
    if (waiting) { console.log('still waiting on delays; run again later'); return; }
    s.phase = 5; save(s);
  }

  if (s.phase === 5) {
    // Last use of the legacy keys is over: they go.
    for (const network of ['ethereum-sepolia', 'stellar-testnet']) {
      for (const v of (await repo.railVaults(network)).filter((x) => x.status === 'RETIRED')) await repo.deleteRailVaultKeys(v.id);
    }
    const me = deployer.address;
    const ADMIN = ethers.ZeroHash;
    const t = treasury.connect(deployer) as ethers.Contract;
    await (await t.pause()).wait();
    for (const role of [await t.EXECUTOR_ROLE(), await t.PAUSER_ROLE(), ADMIN]) await (await t.renounceRole(role, me)).wait();
    for (const addr of [process.env.RAILS_SEPOLIA_LEGACY_ESCROW!, process.env.RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS!]) {
      const e = new ethers.Contract(addr, ESCROW, deployer);
      await (await e.pause()).wait().catch(() => {});
      for (const role of [await e.SWEEPER_ROLE(), await e.PAUSER_ROLE(), ADMIN]) await (await e.renounceRole(role, me)).wait().catch(() => {});
    }
    const p = oldPayout.connect(deployer) as ethers.Contract;
    for (const role of [await p.PAYER_ROLE(), await p.FUNDER_ROLE(), await p.PAUSER_ROLE(), ADMIN]) {
      if (await p.hasRole(role, me)) await (await p.renounceRole(role, me)).wait();
    }
    const og = oldPayout.connect(gov) as ethers.Contract;
    await (await og.pause()).wait().catch(() => {});
    console.log('done. Remove from .env: RAILS_SEPOLIA_GOVERNANCE_KEY and every RAILS_SEPOLIA_LEGACY_*; shred the deployer key file (runbook).');
    s.phase = 6; save(s);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
```

Add `deleteRailVaultKeys(vaultId: string)` to `deal.repository.ts` (`db.delete(schema.railVaultKeys).where(eq(schema.railVaultKeys.vaultId, vaultId))`) and `"custody:migrate": "dotenv -e .env -- tsx src/rails/reserves/migrate-custody-v2.ts"` to `package.json`. The old governance key is admin of the old payout and old registry; the old deployer holds the Treasury, the previous escrow and the previous payout — the renounce list above matches the live roles recorded in the audit (section 8).

- [ ] **Step 2: Rehearse locally**

Run the whole sequence against two local Hardhat nodes (`ORIGIN_CHAIN_ID=31337` and `31338`) with `RAILS_ALLOW_SHORT_DELAYS=1`, `VAULT_DELAY_SECS=120`: deploy the v1 set (`scripts/deploy-origin.ts` + `scripts/deploy-reserves-sepolia.ts` pointed at the local node), let the old runner create two vaults, then deploy v2 (Task 4) and run `custody:migrate` until it prints `done`. Then run `custody:check`.
Expected: `custody:check` exits 0 with no findings; the old vaults and the Treasury hold 0.

- [ ] **Step 3: Commit**

```bash
git add services/deal-engine/src/rails/reserves/migrate-custody-v2.ts services/deal-engine/src/deal.repository.ts services/deal-engine/package.json
git commit -m "Migrate reserves onto custody v2: old vaults drain into new ones, the Treasury empties after its day, legacy keys and roles go"
```

---

### Task 16 (SettlX): runbook, live cut-over and acceptance

**Files:**
- Create: `docs/runbooks/reserve-custody.md`
- Modify: `services/deal-engine/.env.example` (new variables, removed ones)

- [ ] **Step 1: Write the runbook**

`docs/runbooks/reserve-custody.md` must contain these sections, each with the exact commands or clicks:

1. **Who holds what.** Table: key holder name → cold key (Sepolia address, Stellar G key), guardian (yes/no), Safe owner (yes/no), Stellar admin signer (yes/no). The deal-engine holds owner 0 per vault and the operator key; the co-signer host holds owner 1; nobody else holds a vault key.
2. **The co-signer host.** A separate VPS (not `usecert-vps`). Service user `cosigner` with no sudo and no docker group; `/etc/settlx-cosigner/env` mode 0600; key files under `/etc/settlx-cosigner/keys/` mode 0400; listens only on the private network interface (Tailscale) — firewall drops everything else; systemd unit with `NoNewPrivileges=true`, `ProtectSystem=strict`, `ProtectHome=true`, `ReadWritePaths=/var/lib/settlx-cosigner`; the audit log copied off-host hourly (rsync to a bucket the deal-engine host cannot write). Generating its keys: `node -e "console.log(require('ethers').Wallet.createRandom().privateKey)" > keys/sepolia` and `node -e "console.log(require('@stellar/stellar-sdk').Keypair.random().secret())" > keys/stellar`, run on that host.
3. **Limits.** `SEPOLIA_PER_MOVE` = vault cap (500,000), `SEPOLIA_HOT_CEILING` = hot max (500,000), `SEPOLIA_PER_24H` = the hot max; same for Stellar. Changing them is a co-signer host change, reviewed by a second key holder.
4. **Guardian actions** — none of them goes through SettlX:
   - *A pending move you do not recognise* (alert "NOT co-signed by us", or any refill you did not expect): declare its **destination** compromised. Sepolia: Etherscan → VaultRegistry `0x…` → Write → connect the hardware wallet → `declareCompromised(destination)`. Stellar: Stellar Lab → Contract → `declare_compromised(by=<your G>, who=<destination>)` → sign with Freighter + Ledger. The move can then never execute.
   - *A vault owner key may have leaked*: `declareCompromised(<that owner address>)`; the key can no longer sign or cancel; the other two owners move the vault's money to a fresh vault.
   - *Stop everything*: Sepolia escrow and payout `pause()` (guardians hold `PAUSER_ROLE`).
   - *The cold key holder cancels*: Sepolia — sign the EIP-712 `Cancel(bytes32 id)` with domain `{name:"SettlX reserve vault", version:"1", chainId, verifyingContract: vault}` in any wallet that supports `eth_signTypedData_v4`, then submit `cancel(id, sig)` from Etherscan; Stellar — `cancel(owner=<cold G>, id)` in Stellar Lab.
5. **Cut-over** (one time; this task's Step 2).
6. **Cleanup checklist** (this task's Step 3).
7. **Drill, quarterly.** On testnet: propose a refill from a vault, let the alert fire, a guardian declares a throwaway destination and confirms the execute reverts; the cold key cancels a second proposal.

- [ ] **Step 2: Cut over on the live deployment**

In order, on `usecert-vps` and the co-signer host:

1. Deploy and start the co-signer (runbook §2) with Sepolia and Stellar configured; `curl` its `/v1/keys` from the deal-engine host over the private network.
2. Run Task 4's deploy against Sepolia (`OPERATOR` = the address of `RAILS_SEPOLIA_KEY`, `CUSTODY_ADMIN` = the Safe, `MAX_PAYOUT` = 25,000 or the agreed figure ≤ the hot ceiling). Record `custody-11155111.json`.
3. Run Task 13's deploy against Stellar testnet. The Stellar admin multisig signs `add_creator` and `add_guardian` in Stellar Lab.
4. Update `services/deal-engine/.env` on the server: set `RAILS_SEPOLIA_REGISTRY`, `RAILS_SEPOLIA_FACTORY`, `RAILS_SEPOLIA_ESCROW`, `RAILS_SEPOLIA_PAYOUT` to the v2 addresses, `RAILS_STELLAR_REGISTRY`, `RAILS_STELLAR_SOROBAN_RPC`, `RAILS_COSIGNER_URL`, `RAILS_COSIGNER_HMAC_KEY`; move the old values to `RAILS_SEPOLIA_LEGACY_REGISTRY`, `RAILS_SEPOLIA_LEGACY_PAYOUT`, `RAILS_SEPOLIA_LEGACY_TREASURY`, `RAILS_SEPOLIA_LEGACY_ESCROW`, `RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS`; remove `RAILS_VAULT_DELAY_SECS=300`. The SettlX deposit watcher must keep watching the legacy escrow until the migration's phase 5 pauses it.
5. Deploy the new deal-engine build; stop the service; run `corepack pnpm --filter @settlx/deal-engine custody:migrate` repeatedly until it prints `done` (≈ one old-registry delay, then 24 h for the Treasury).
6. Remove `RAILS_SEPOLIA_GOVERNANCE_KEY` and every `RAILS_SEPOLIA_LEGACY_*` from `.env`; `shred -u /home/apps/securex-bridge/sepolia-deployer.key`; `shred -u` every `.env.bak-*` under `services/deal-engine`; start the service.

- [ ] **Step 3: Acceptance**

Run on the server: `corepack pnpm --filter @settlx/deal-engine custody:check`
Expected: exit 0, no findings, on both rails.

Then re-run the audit's read-only checks (section 8): every ACTIVE vault's `owner1` equals the co-signer and `owner2` the cold key; `rail_vault_keys` has exactly one row per non-retired vault and none for retired ones; registry `delay()` = 86400; no `DEFAULT_ADMIN_ROLE` anywhere but the Safe; at least two `GUARDIAN_ROLE` holders; the old Treasury holds 0 and the deployer holds no role on any contract; the Stellar vault account `GBXDAD…YCCD` holds 0 and a registry-built vault contract holds the Stellar reserve.

- [ ] **Step 4: Commit**

```bash
git add docs/runbooks/reserve-custody.md services/deal-engine/.env.example
git commit -m "Reserve custody runbook: who holds which key, the co-signer host, guardian actions, cut-over and drill"
```

---

## Out of scope (recorded so it is not lost)

- Moving SettlX off the shared `apps` user (passwordless sudo, docker group, co-hosted RWA-Experts and OmniSwap) and `DATA_ROOT_KEY` into a KMS. After this plan the deal-engine host no longer holds two keys of any vault, so its compromise is bounded by the co-signer's refill limits and the hot wallet; the host hardening is still owed (audit R-01, R-09) and is its own plan.
- A per-window cap inside `RedemptionPayout` (audit O-04). `maxPayout` is set at or below the hot ceiling here; a windowed limit needs a contract change of its own.
- Hot wallets remain single keys by design (R-06); their exposure is the hot ceiling.

---

## Amendment of 2026-10-29: the five open items of the final review

Source: `docs/reserve-custody-proposal.md`, "Open items from the final review", items 1 to 5. Same Global Constraints as above. Decision for item 2 (taken 2026-10-29): **a guardian-removal delay much longer than the transfer delay** (14 days by default), not the other two options. Rationale: a guardian keeps its veto (declaring a rescue target) until its removal is final, and the admin's fastest path to a rescue is one delay for a planted guardian's seniority plus one delay for the rescue itself; a removal delay of at least three transfer delays and at least seven days keeps every honest guardian's veto alive through that path, with every step paging. It is time, not a cryptographic guarantee, and the documentation must say so.

### Task 17 (SettlX): refills stop after a guardian action (open item 1)

**Files:** `services/cosigner/src/{policy,evm,stellar,server}.ts` and tests; `services/deal-engine/src/rails/reserves/{runner,sepolia-vaults,stellar-vaults,plan,cosigner}.ts` and tests; `docs/runbooks/reserve-custody.md`; `services/deal-engine/.env.example`.

The co-signer signs moves out of a vault whose owner 0 (the server key) a guardian has declared. The proposal then reverts on chain, but the EVM co-signature never expires, so the co-signer keeps counting it against its refill ceiling. A routine guardian action stops refills within a pass or two.

1. **Co-signer fact.** `ChainFacts` gains `sourceServerHealthy: boolean`: the source vault's owner at index 0 (owner order is fixed, never reorder) is not declared compromised in the registry. Build it from the chain in `evm.ts` (registry `isCompromised(owner0)`) and `stellar.ts` (the Soroban registry's compromised check for owner 0). `decide()` refuses, with reason `source server key declared`, for every reason (REFILL, ROTATION, SPREAD), before anything is counted. Policy test for the refusal; evm/stellar tests that the fact is read from the registry for owner index 0.
2. **Deal-engine pre-check.** Before asking the co-signer for a move out of a vault, read whether that vault's owner 0 is declared. If it is, do not request, do not plan moves out of it, and log it once per vault per process (not every pass). Tests.
3. **Re-broadcast instead of write-off (EVM).** When a move fails with `NotSent` *after* the co-signer returned its signature (estimateGas revert, operator out of gas, nonce error, a timeout after signing), keep the move unconfirmed (PROPOSED, `unconfirmed: true`) with the stored co-signature, and on the next pass re-broadcast the same `(to, amount, ref)` with that same signature instead of requesting a new one. Mark it FAILED only when the failure is permanent: the source vault's owner 0 or the destination is declared, or the destination is no longer a destination. In that case the error text must say the co-signer still counts the signature until it is spent or the cold-key ceremony uses it, and the runbook gets a paragraph on that case. Persist the co-signature before broadcasting, so a crash between signing and sending does not lose it. Tests: transient NotSent after signing → stays unconfirmed, next pass re-broadcasts with the stored signature and makes no second co-signer request; permanent → FAILED with that error.
4. **`tx.wait()` timeout.** Every EVM send in the reserves drivers waits at most `RAILS_TX_WAIT_MS` (default 600000). A timeout is *not* NotSent: the outcome is unknown, so the move stays unconfirmed and is looked up on the next pass. Document the variable in `services/deal-engine/.env.example`. Test with a fake provider that never confirms.

### Task 18 (both repos): the guardian guarantee, and a long guardian-removal delay (open item 2)

**Files:** private blockchain: `contracts/origin/VaultRegistry.sol`, its tests, `scripts/lib/custody-v2.ts` and its tests, `hardhat.config.ts`. SettlX: `contracts/vault-registry/src/{lib,test}.rs`, `services/deal-engine/src/rails/reserves/abi/VaultRegistry.json`, `services/deal-engine/src/rails/reserves/{deploy-stellar-custody,custody-check}.ts` and tests, `docs/runbooks/reserve-custody.md`, `docs/reserve-custody-proposal.md`.

1. **Solidity.** `VaultRegistry` gains an immutable `guardianRemovalDelay`, set in the constructor. The constructor refuses (custom error `GuardianRemovalDelayTooShort(uint64)`) a value below `3 * delay` on every chain, and below `MIN_GUARDIAN_REMOVAL_DELAY = 7 days` off test chains (reuse the existing `_isTestChain()`). `scheduleGuardianRemoval` uses `guardianRemovalDelay` instead of `delay`. Every constructor call site, test fixture and the ABI copy in SettlX are updated. Tests: both floors, the removal timing, and an attack test: the admin schedules removal of the only honest guardian and grants a new guardian at the same moment; once the new guardian is senior the admin proposes a rescue; the honest guardian, still in its role, declares the rescue target and the rescue cannot execute; only after `guardianRemovalDelay` is the honest guardian gone.
2. **Deploy.** `custody-v2.ts` passes 14 days (1209600 s) by default; an override (`GUARDIAN_REMOVAL_DELAY_SECS`) is accepted only on test chains, mirroring how the vault delay override works. Refuse bad input before any transaction, like the other inputs.
3. **Soroban.** `vault-registry` stores `guardian_removal_delay` set at initialisation with the same two rules (the test-network allowance works exactly as the existing delay floor does), `remove_guardian` schedules with it, and a getter exposes it. `deploy-stellar-custody.ts` passes 14 days by default. Rust tests mirroring the Solidity ones, including the attack sequence.
4. **Custody check.** `custody:check` reads `guardianRemovalDelay` (EVM) and the Soroban getter, and reports a finding when it is below 14 days on a non-rehearsal run.
5. **Words.** Replace the guarantee in the `VaultRegistry` NatSpec, the Soroban doc comments, the runbook and the proposal doc with: while one honest guardian holds the role and watches, the multisig cannot move reserves for at least the guardian-removal delay after it first acts against the guardians, and every step pages; past that window a compromised multisig is not contained. Mark open item 2 done in the proposal doc with that wording.
6. **Hardhat.** Add a `sepolia` network to `hardhat.config.ts`, defined only when `SEPOLIA_RPC_URL` is set, with the deployer key read from an environment variable (never a file in the repo). This closes the "Blocks live use" line about it; update the proposal doc.

### Task 19 (SettlX): the monitor watches payout and escrow, and cannot die silently (open item 3)

**Files:** `services/cosigner/src/{monitor,config,main}.ts` and tests, `services/cosigner/.env.example`, `docs/runbooks/reserve-custody.md`.

1. **Scope.** The monitor also watches the EVM `RedemptionPayout` and `DepositEscrow` (addresses from new config `SEPOLIA_PAYOUT`, `SEPOLIA_ESCROW`, required when the Sepolia rail is configured): role grants and revocations, any change of the payout limit (read the contract for the exact event and function names), pause and unpause, and every transfer of the reserve token out of the payout contract above `PAYOUT_ALERT_ABOVE` (in token units, required). Each pages through the existing alert path. If the Stellar side has equivalent contracts, cover them; if not, say so in the runbook.
2. **Liveness.** After every complete monitor pass, the co-signer pings `HEARTBEAT_URL` (a dead-man service such as healthchecks.io, which alerts when pings stop). Required in production; the co-signer refuses to start without it unless `COSIGNER_DEV_NO_HEARTBEAT=1`, exactly as the webhook works today. A failed ping is logged and retried next pass, never fatal. Tests: pings after a pass, none after a failed pass, start refused without it.
3. **Runbook.** How to set up the heartbeat check, and a guardian-run second watcher (the same monitor started with no signing keys, on a guardian's own machine, alerting the guardian directly).

### Task 20 (SettlX): moves out of a delisted vault, co-signer rotation, and the manual signing tool (open item 4)

**Files:** `services/cosigner/src/{policy,evm,stellar,config}.ts` and tests; new `services/deal-engine/src/rails/reserves/manual-sign.ts` with tests and a `custody:sign` script in `services/deal-engine/package.json`; `docs/runbooks/reserve-custody.md`.

1. **Delisted source.** `decide()` allows a ROTATION out of a vault that is factory/registry-built but no longer listed, when the destination is a healthy listed registry vault whose owners pass `destinationOwnersOk`. REFILL and SPREAD still require a listed source. Tests both ways.
2. **Co-signer rotation.** New optional config `NEXT_COSIGNER` and `NEXT_COLD` (EVM address / Stellar account, per chain). For ROTATION only, a destination whose owner 1 is `NEXT_COSIGNER` (and owner 2 is the cold key or `NEXT_COLD`) passes `destinationOwnersOk`. Tests; runbook steps for rotating the co-signer using it.
3. **Manual signing tool.** `custody:sign` builds the exact proposal a vault expects (EVM: the EIP-712 typed data and digest the `ReserveVault` uses for a transfer or rescue; Stellar: the Soroban invocation and its authorization entry for a given owner), prints it for review, and either signs it with a key file given on the command line (never from `.env`) or writes the payload for a hardware wallet / Stellar Lab. A second mode combines two signatures and prints the submission (calldata for Etherscan, XDR for Stellar Lab); it never sends anything itself. Tests: the digest matches the contract's own digest functions on recorded vectors; a two-signature bundle verifies. Runbook incident procedures (manual owner-0 signing, "server key + cold key" ceremony, Stellar rescue and admin rescue) are rewritten to use it.

### Task 21 (SettlX): custody check verifies the admin really is a multisig (open item 5)

**Files:** `services/deal-engine/src/rails/reserves/custody-check.ts` and tests, `docs/runbooks/reserve-custody.md`.

1. **EVM.** For the address holding `DEFAULT_ADMIN_ROLE` on each custody contract: it has code, `getThreshold()` ≥ `CUSTODY_MIN_SAFE_THRESHOLD` (default 2), `getOwners().length` ≥ threshold + 1, and no owner is a known platform key (the server keys of `rail_vault_keys`, the operator, the hot wallet, the co-signer, the cold key). Any failure is a finding.
2. **Stellar.** The registry admin account: its medium threshold is > 0, no single signer (master key included) has weight ≥ the medium threshold, the signers' total weight reaches it, at least two signers, and none is a known platform key. Any failure is a finding.
3. Tests for each finding with fake providers / Horizon responses; the runbook's acceptance step lists these checks.
