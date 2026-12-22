/**
 * The end-to-end settlement check: one deal, created, funded, activated and
 * released against the live SecureX devnet.
 *
 * A script rather than a jest test because it talks to a shared live chain and
 * takes half a minute; `test/` keeps the checks that need no chain. Run it:
 *
 *   SECUREX_REGISTRAR_KEY=0x... pnpm --filter @settlx/securex e2e
 *   (SECUREX_ESCROW overrides the manifest's escrow after an upgrade; SECUREX_ISSUER adds the rails checks)
 *
 * It exits non-zero on any failed check, so CI can call it directly.
 *
 * ## The stall this flow used to have
 *
 * Worth reading before debugging a hang here, because FOUR explanations were
 * wrong before the right one, and three of them are still plausible enough to
 * waste an afternoon on again:
 *
 *   - **Not the node.** During a stall the validator sat under 1% CPU with
 *     ZERO pending transactions, producing a block per transaction in two to
 *     eight seconds.
 *   - **Not the RPC rate limiter.** Disabling `limit_req` on `/rpc` entirely
 *     reproduced the stall unchanged.
 *   - **Not jest.** It reproduced in a plain `tsx` process.
 *   - **Not ethers reusing a dead HTTP connection**, which an earlier version
 *     of this comment asserted as the answer. That change -- `Connection:
 *     close` in `src/provider.ts` -- is still there and is defensible on its
 *     own, but it was not the cause: the stall came back with it in place, in
 *     a browser, where `fetch` is not undici at all.
 *
 * **It was `tx.wait()` waiting for a block that this chain had no reason to
 * produce.** `wait()` subscribes to new blocks and re-checks the receipt on
 * each one, which is correct on a chain with a block schedule. SecureX runs
 * `xemptyblockperiodseconds: 86400`: a block when a transaction arrives, then
 * nothing for a day. If the block carrying the transaction is produced before
 * `wait()` has subscribed, no further block ever comes and the caller sits
 * forever on a receipt that is already on the chain.
 *
 * What finally named it was reading a "stuck" deal straight off the contract
 * mid-hang and finding it in state `Created` while the caller was still
 * waiting to be told. The fix is `awaitReceipt` in `src/escrow.ts`: poll
 * `eth_getTransactionReceipt` on a timer, so there is no event to miss.
 */

import { ethers } from 'ethers';
import { connect, makeProvider } from '../src/index';
import { assertMatchesCore } from '../src/typed-data';
import { dealSalt, deriveDealIdentity } from '@settlx/shared';

const RPC = process.env.SECUREX_RPC ?? 'https://secure.qwilon.com/rpc';
const MANIFEST = process.env.SECUREX_MANIFEST ?? 'https://secure.qwilon.com/devnet.json';
const PASS = 'correct horse battery staple';

const t0 = Date.now();
const step = (m: string) => console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

let failures = 0;
function check(what: string, ok: boolean, detail = '') {
  if (ok) {
    console.log(`  ok   ${what}`);
  } else {
    failures++;
    console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`);
  }
}

/**
 * The manifest, from a URL or from a path on disk.
 *
 * It used to be `fetch(MANIFEST)` and nothing else, which stopped working the
 * day the devnet origin went behind a credential: the only default is an
 * https URL that now answers 401, and this script is most useful run ON the
 * host, where the file is sitting in /var/www and no credential is needed to
 * read it. `file://` is not an answer — Node's fetch rejects that scheme with
 * "not implemented... yet...", which is a confusing thing to meet while
 * debugging a settlement.
 */
async function readManifest(where: string): Promise<any> {
  if (/^https?:\/\//.test(where)) {
    const res = await fetch(where);
    if (!res.ok) {
      throw new Error(
        `devnet manifest unreachable at ${where} (HTTP ${res.status})` +
          (res.status === 401 ? ' — the origin is credential-gated; point SECUREX_MANIFEST at the file on the host' : ''),
      );
    }
    return res.json();
  }
  const { readFileSync } = await import('node:fs');
  return JSON.parse(readFileSync(where.replace(/^file:\/\//, ''), 'utf8'));
}

async function main() {
  const manifest = (await readManifest(MANIFEST)) as {
    chainId: number;
    contracts: { escrow: string; token: string; dispenser: string };
  };
  const registrarKey = process.env.SECUREX_REGISTRAR_KEY;
  if (!registrarKey) throw new Error('set SECUREX_REGISTRAR_KEY');

  // The typed-data structs must equal @securex/core's. If they ever do not,
  // every counterparty signature recovers to a random address and the escrow
  // reverts with "not a party" -- which reads like an authorisation bug and
  // is a typo in a struct.
  assertMatchesCore(require('@securex/core'));
  check('EIP-712 structs match @securex/core', true);

  // Through the package's own helper, so the script exercises the connection
  // handling the platform will actually use rather than a second version of it.
  const provider = makeProvider(RPC, manifest.chainId);

  const sx = connect({
    rpcUrl: RPC, provider, escrow: process.env.SECUREX_ESCROW ?? manifest.contracts.escrow,
    token: manifest.contracts.token, registrarKey, chainId: manifest.chainId,
  });

  check('chain id matches the manifest', Number(await sx.chainId()) === manifest.chainId);

  // Fresh identities. Gas is zero, so a new account costs nothing, and
  // sharing one across runs is how three earlier e2e runs collided on nonces.
  const stamp = Date.now();
  const buyerId = await deriveDealIdentity(PASS, dealSalt(`e2e-b-${stamp}`));
  const sellerId = await deriveDealIdentity(PASS, dealSalt(`e2e-s-${stamp}`));
  const platform = ethers.Wallet.createRandom();
  const buyer = buyerId.wallet.connect(provider);

  const decimals = await sx.tokenDecimals();
  const total = ethers.parseUnits('10', decimals);
  const dealId = ethers.hexlify(ethers.randomBytes(32));

  const dispenser = new ethers.Contract(
    manifest.contracts.dispenser, ['function drip(address to)'],
    ethers.Wallet.createRandom().connect(provider),
  );
  await (await dispenser.drip(buyer.address, { gasPrice: 0, gasLimit: 250_000 })).wait();
  step('buyer funded from the faucet');

  // The deal the application creates: ten per cent on top as the guaranty
  // fund, two per cent of the price as the platform's fee out of it.
  const buffer = (total * 1000n) / 10_000n;
  const fee = (total * 200n) / 10_000n;

  const content = Buffer.from(JSON.stringify({ note: 'e2e' }));
  await sx.createDeal({
    dealId, buyer: buyer.address, seller: sellerId.identity.address,
    platform: platform.address, total, buffer, fee,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 86_400),
    contentHash: ethers.keccak256(content),
    commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash],
    content,
  });
  check('deal is Created', (await sx.readDeal(dealId)).state === 'Created');

  const buyerBefore = await sx.tokenBalance(buyer.address);
  // The buyer SIGNS an allowance and sends nothing; the relay submits the
  // permit and then `fund`. This is how a counterparty with no wallet and no
  // gas puts money into escrow.
  const permitDeadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const permit = await sx.permitDigest(buyer.address, total + buffer, permitDeadline);
  await sx.permitAndFund(dealId, buyer.address, permitDeadline,
    await buyerId.wallet.signTypedData(permit.domain, permit.types, permit.value));
  check('deal is Funded', (await sx.readDeal(dealId)).state === 'Funded');
  const pulled = buyerBefore - (await sx.tokenBalance(buyer.address));
  check('funding took the price AND the guaranty fund', pulled === total + buffer,
    `${pulled} != ${total + buffer}`);
  check('no fee is paid before both sides sign',
    (await sx.tokenBalance(platform.address)) === 0n);

  const act = await sx.activateDigest(dealId, 1n);
  await sx.activateDeal(dealId, 1n, [
    await buyerId.wallet.signTypedData(act.domain, act.types, act.value),
    await sellerId.wallet.signTypedData(act.domain, act.types, act.value),
  ]);
  check('deal is Active after two typed-data signatures', (await sx.readDeal(dealId)).state === 'Active');
  // Measured at the platform's own address, which was minted for this run --
  // so its whole balance is this deal's fee and nothing else.
  check('the platform was paid its fee at activation',
    (await sx.tokenBalance(platform.address)) === fee);
  check('the fee came out of the buffer, not the price',
    (await sx.readDeal(dealId)).bufferSpent === fee);

  // A cost paid out of the guaranty fund -- an inspection -- to an address
  // that is not a party. The platform alone cannot do it, nor with the
  // seller: the buyer must be one of the two.
  const inspector = ethers.Wallet.createRandom().address;
  const charge = buffer / 4n;
  const chg = await sx.chargeBufferDigest(dealId, inspector, charge, 1001n);
  const platformCharge = await platform.signTypedData(chg.domain, chg.types, chg.value);
  const sellerCharge = await sellerId.wallet.signTypedData(chg.domain, chg.types, chg.value);
  let chargeRefused = false;
  try {
    await sx.chargeBuffer(dealId, inspector, charge, 1001n, [platformCharge, sellerCharge]);
  } catch {
    chargeRefused = true;
  }
  check('a charge without the buyer is refused', chargeRefused);
  await sx.chargeBuffer(dealId, inspector, charge, 1002n, await (async () => {
    const c2 = await sx.chargeBufferDigest(dealId, inspector, charge, 1002n);
    return [
      await buyerId.wallet.signTypedData(c2.domain, c2.types, c2.value),
      await platform.signTypedData(c2.domain, c2.types, c2.value),
    ];
  })());
  check('the inspector was paid out of the fund', (await sx.tokenBalance(inspector)) === charge);

  const before = await sx.tokenBalance(sellerId.identity.address);
  const rel = await sx.releaseDigest(dealId, sellerId.identity.address, total, 2n);
  const sellerSig = await sellerId.wallet.signTypedData(rel.domain, rel.types, rel.value);
  const platformSig = await platform.signTypedData(rel.domain, rel.types, rel.value);

  // One signature refused, then two accepted, on the SAME deal with the SAME
  // seller signature. That pairing is what makes the refusal mean "quorum"
  // rather than "state", "deadline" or "destination" -- all of which are
  // identical when the release succeeds a moment later.
  const escrowRead = new ethers.Contract(
    sx.escrowAddress,
    ['function release(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)'],
    provider,
  );
  let refused = false;
  try {
    await escrowRead.release.staticCall(dealId, sellerId.identity.address, total, 2n, [sellerSig]);
  } catch {
    refused = true;
  }
  check('one signature is refused', refused);

  await sx.releaseTo(dealId, sellerId.identity.address, total, 2n, [platformSig, sellerSig]);
  const after = await sx.readDeal(dealId);
  check('deal is Settled', after.state === 'Settled', `state=${after.state}`);

  const paid = (await sx.tokenBalance(sellerId.identity.address)) - before;
  check('seller received the full amount', paid === total, `${paid} != ${total}`);

  // The buyer ends down exactly the price and the fee: the rest of the
  // guaranty fund came back the moment the deal settled.
  const buyerNet = buyerBefore - (await sx.tokenBalance(buyer.address));
  check('the unspent guaranty fund came back to the buyer', buyerNet === total + fee + charge,
    `buyer is down ${buyerNet}, expected ${total + fee + charge}`);
  check('the buyer never sent a transaction',
    (await provider.getTransactionCount(buyer.address)) === 0);

  // The product claim, as a number. A wallet that never sent a transaction
  // has nonce 0: the seller was paid ten tokens without ever touching the
  // network, holding gas, or approving a prompt.
  check(
    'seller never sent a transaction',
    (await provider.getTransactionCount(sellerId.identity.address)) === 0,
  );
  check(
    'platform signer never sent a transaction',
    (await provider.getTransactionCount(platform.address)) === 0,
  );

  // ---- a deal created and never funded is cancelled by the registrar ------
  {
    const b = await deriveDealIdentity(PASS, dealSalt(`e2e-cb-${stamp}`));
    const s2 = await deriveDealIdentity(PASS, dealSalt(`e2e-cs-${stamp}`));
    const id = ethers.hexlify(ethers.randomBytes(32));
    await sx.createDeal({
      dealId: id, buyer: b.identity.address, seller: s2.identity.address, platform: platform.address,
      total, buffer, fee, deadline: BigInt(Math.floor(Date.now() / 1000) + 86_400),
      contentHash: ethers.keccak256('0x'), commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash],
      content: new Uint8Array(),
    });
    await sx.cancelDeal(id);
    check('an unfunded deal can be cancelled, and ends Refunded', (await sx.readDeal(id)).state === 'Refunded');
  }

  // ---- a funded, active deal refunded by buyer + platform ----------------
  {
    const b = await deriveDealIdentity(PASS, dealSalt(`e2e-rb-${stamp}`));
    const s3 = await deriveDealIdentity(PASS, dealSalt(`e2e-rs-${stamp}`));
    await (await dispenser.drip(b.identity.address, { gasPrice: 0, gasLimit: 250_000 })).wait();
    const id = ethers.hexlify(ethers.randomBytes(32));
    await sx.createDeal({
      dealId: id, buyer: b.identity.address, seller: s3.identity.address, platform: platform.address,
      total, buffer, fee, deadline: BigInt(Math.floor(Date.now() / 1000) + 86_400),
      contentHash: ethers.keccak256('0x'), commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash],
      content: new Uint8Array(),
    });
    const start = await sx.tokenBalance(b.identity.address);
    const pd = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const pm = await sx.permitDigest(b.identity.address, total + buffer, pd);
    await sx.permitAndFund(id, b.identity.address, pd, await b.wallet.signTypedData(pm.domain, pm.types, pm.value));
    const a2 = await sx.activateDigest(id, 1n);
    await sx.activateDeal(id, 1n, [
      await b.wallet.signTypedData(a2.domain, a2.types, a2.value),
      await s3.wallet.signTypedData(a2.domain, a2.types, a2.value),
    ]);
    const rf = await sx.refundDigest(id, 900n);
    await sx.refundDeal(id, 900n, [
      await b.wallet.signTypedData(rf.domain, rf.types, rf.value),
      await platform.signTypedData(rf.domain, rf.types, rf.value),
    ]);
    check('the refunded deal ends Refunded', (await sx.readDeal(id)).state === 'Refunded');
    const lost = start - (await sx.tokenBalance(b.identity.address));
    check('a refund returns everything but the fee already paid', lost === fee, `buyer is down ${lost}, expected ${fee}`);
  }

  // Rails: a deposit is minted under its origin, once; a withdrawal burns it
  // back with the holder's permit, once, and never past the origin's backing.
  const issuer = process.env.SECUREX_ISSUER;
  if (!issuer) {
    console.log('  skip rails checks: set SECUREX_ISSUER');
  } else {
    const rx = connect({
      rpcUrl: RPC, provider, escrow: process.env.SECUREX_ESCROW ?? manifest.contracts.escrow,
      token: manifest.contracts.token, registrarKey, chainId: manifest.chainId, issuer,
    });
    const h = await deriveDealIdentity(PASS, dealSalt(`e2e-rail-${stamp}`));
    const who = h.identity.address;
    const origin = ethers.id(`e2e-origin-${stamp}`);
    const depositRef = ethers.id(`e2e-deposit-${stamp}`);
    const minted = await rx.issueDeposit(who, 5_000_000n, origin, depositRef);
    check('a deposit is minted', !!minted.txHash && (await rx.tokenBalance(who)) === 5_000_000n);
    check('the same deposit is not minted twice', (await rx.issueDeposit(who, 5_000_000n, origin, depositRef)).txHash === null
      && (await rx.tokenBalance(who)) === 5_000_000n);
    check('the origin counts the deposit as backing', (await rx.backing(origin)) === 5_000_000n);
    let testMoneyRefused = false;
    try { await rx.issueDeposit(who, 1n, ethers.id('devnet-test-funds'), ethers.id(`e2e-tm-${stamp}`)); } catch { testMoneyRefused = true; }
    check('a deposit cannot be minted as test money', testMoneyRefused);

    const redemptionRef = ethers.id(`e2e-redeem-${stamp}`);
    const dl = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const rp = await rx.redeemPermitDigest(who, 2_000_000n, dl);
    const rsig = await h.wallet.signTypedData(rp.domain, rp.types, rp.value);
    const burned = await rx.redeemWithPermit(who, 2_000_000n, origin, redemptionRef, dl, rsig);
    check("a withdrawal burns with the holder's permit", !!burned.txHash && (await rx.tokenBalance(who)) === 3_000_000n
      && (await rx.backing(origin)) === 3_000_000n && (await rx.redemptionDone(redemptionRef)));
    check('the same withdrawal does not burn twice',
      (await rx.redeemWithPermit(who, 2_000_000n, origin, redemptionRef, dl, rsig)).txHash === null
      && (await rx.tokenBalance(who)) === 3_000_000n);

    // Enough balance, but most of it backed on another origin.
    await rx.issueDeposit(who, 5_000_000n, ethers.id(`e2e-origin2-${stamp}`), ethers.id(`e2e-deposit2-${stamp}`));
    const big = await rx.redeemPermitDigest(who, 4_000_000n, dl);
    let overRefused = false;
    try {
      await rx.redeemWithPermit(who, 4_000_000n, origin, ethers.id(`e2e-redeem2-${stamp}`), dl,
        await h.wallet.signTypedData(big.domain, big.types, big.value));
    } catch { overRefused = true; }
    check("a withdrawal past the origin's backing is refused", overRefused && (await rx.tokenBalance(who)) === 8_000_000n);
  }

  // ---- a hybrid deal: two halves per signature, on the escrow's published verifier -----
  const pqVerifier = process.env.SECUREX_PQ_VERIFIER;
  if (!pqVerifier) {
    console.log('  skip hybrid deal: set SECUREX_PQ_VERIFIER');
  } else {
    // A client of its own: the rails checks above sent from the registrar through a second client, whose nonce
    // counter this script's first client never saw, so that one would send with a nonce the chain already used.
    const hx = connect({
      rpcUrl: RPC, provider, escrow: process.env.SECUREX_ESCROW ?? manifest.contracts.escrow,
      token: manifest.contracts.token, registrarKey, chainId: manifest.chainId,
    });
    const { mlDsa65FromSeed, signHybrid } = await import('@settlx/shared');
    const core = require('@securex/core');
    const pqOf = () => mlDsa65FromSeed(ethers.randomBytes(32));
    const [bPq, sPq, pPq] = [pqOf(), pqOf(), pqOf()];
    const hStamp = Date.now();
    const hb = (await deriveDealIdentity(PASS, dealSalt(`e2e-hb-${hStamp}`))).wallet.connect(provider);
    const hs = (await deriveDealIdentity(PASS, dealSalt(`e2e-hs-${hStamp}`))).wallet;
    const hp = ethers.Wallet.createRandom();
    const hId = ethers.hexlify(ethers.randomBytes(32));
    const hTotal = ethers.parseUnits('10', decimals);
    const hBuffer = (hTotal * 1000n) / 10_000n;
    const hFee = (hTotal * 200n) / 10_000n;
    await (await dispenser.drip(hb.address, { gasPrice: 0, gasLimit: 250_000 })).wait();
    await hx.createDeal({
      dealId: hId, buyer: hb.address, seller: hs.address, platform: hp.address, total: hTotal, buffer: hBuffer, fee: hFee,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 3600), contentHash: ethers.keccak256('0x'),
      commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash], content: new Uint8Array(),
      pq: { scheme: 2, commitments: [core.pqKeyHash(bPq.publicKey), core.pqKeyHash(sPq.publicKey), core.pqKeyHash(pPq.publicKey)] },
    });
    const binding = await hx.pqBindingOf(hId);
    check('the hybrid deal names the published verifier', binding.verifier.toLowerCase() === pqVerifier.toLowerCase());
    // The permit stays ECDSA: it is the token's message, not the escrow's.
    const hPd = BigInt(Math.floor(Date.now() / 1000) + 3600);
    const hPermit = await hx.permitDigest(hb.address, hTotal + hBuffer, hPd);
    await hx.permitAndFund(hId, hb.address, hPd, await hb.signTypedData(hPermit.domain, hPermit.types, hPermit.value));
    const act = await hx.activateDigest(hId, 1n);
    const actTx = await hx.activateDeal(hId, 1n, [await signHybrid(hb, act as any, bPq), await signHybrid(hs, act as any, sPq)]);
    const rel = await hx.releaseDigest(hId, hs.address, hTotal, 2n);
    // Bare ECDSA from the same two seats, on the same release, while the deal is Active: nothing else is wrong with
    // it, so the refusal must be the signature check's ("hybrid signature required", DealEscrow._signer), not a
    // state or nonce one. Asked with eth_call; nothing is sent.
    const hEscrow = new ethers.Contract(
      hx.escrowAddress,
      ['function release(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)'],
      provider,
    );
    let bareReason = 'the escrow accepted it';
    try {
      await hEscrow.release.staticCall(hId, hs.address, hTotal, 2n, [
        await hp.signTypedData(rel.domain, rel.types as any, rel.value),
        await hs.signTypedData(rel.domain, rel.types as any, rel.value),
      ]);
    } catch (e: any) {
      bareReason = String(e?.reason ?? e?.shortMessage ?? e?.message ?? e);
    }
    check('a bare ECDSA quorum is refused on a hybrid deal, by the signature check', /hybrid signature required/.test(bareReason), bareReason);
    const relTx = await hx.releaseTo(hId, hs.address, hTotal, 2n, [await signHybrid(hp, rel as any, pPq), await signHybrid(hs, rel as any, sPq)]);
    check('the hybrid deal settles on hybrid signatures', (await hx.readDeal(hId)).state === 'Settled');
    for (const [what, h] of [['activate', actTx.txHash], ['release', relTx.txHash]] as const) {
      const rc = await provider.getTransactionReceipt(h);
      console.log(`  gas  hybrid ${what}: ${rc?.gasUsed}`);
      check(`hybrid ${what} fits the 12M class`, !!rc && rc.gasUsed < 12_000_000n);
    }
  }

  provider.destroy();
}

main()
  .then(() => {
    console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((e) => {
    console.error('\nERROR', e);
    process.exit(1);
  });
