import { useCallback, useEffect, useState } from 'react';
import { connect, makeProvider, type Securex } from '@settlx/securex';
import { ethers } from 'ethers';
import {
  dealIdentity, dealWallet, isUnlocked, lock, unlock, signTypedDataForDeal,
} from './signing';

/**
 * A settlement on SecureX, shown from all three sides at once.
 *
 * ## Why three panes and not one
 *
 * Every other screen in this app is one party's view of a deal, which is
 * correct for a user and useless for understanding the mechanism: the whole
 * point of the escrow is *who is unable to do what*, and one pane can only
 * ever show what its owner can. Side by side, the buyer approves, the seller
 * approves, and SettlX — which can relay both and release neither — sits
 * between them with a column of its own that is conspicuously short.
 *
 * ## What is real here
 *
 * The chain is. Deals are created, funded, activated and released against the
 * deployed `DealEscrow` on the SecureX devnet, and the transaction hashes are
 * the ones you can look up. The per-deal keys are the real derivation from
 * `signing.ts` — PBKDF2 over a passphrase plus `settlx:deal:<id>`, secp256k1,
 * private half never leaving this tab.
 *
 * ## What is NOT real, said plainly because the screen is persuasive
 *
 * **The platform relay key lives in this page.** In production it belongs to
 * `deal-engine`, server-side, and a browser never sees it; a counterparty's
 * client sends typed-data signatures to the platform and the platform relays.
 * Here the page plays the platform so the flow can be watched end to end
 * without the backend running. That is a demonstration convenience and the
 * banner says so — it is the one thing on this screen that must not be
 * mistaken for the design.
 *
 * **Both counterparties share one passphrase.** Two people would each have
 * their own; one tab cannot. The keys are still separately derived and
 * separately held, which is the property being shown.
 */

const MANIFEST_URL = import.meta.env.VITE_SECUREX_MANIFEST ?? '/devnet.json';

/**
 * Absolute, because ethers will not take a path.
 *
 * `fetch('/rpc')` is fine and `new JsonRpcProvider('/rpc')` is not: ethers
 * parses the string for a scheme and rejects it with "unsupported protocol
 * /rpc" -- which arrives at the first chain call, long after the page has
 * loaded and looked healthy. Resolving against the page's own origin keeps
 * the deployment untouched (still same-origin, still behind the same proxy)
 * and gives ethers the URL it needs.
 */
const RPC_URL = new URL(
  import.meta.env.VITE_SECUREX_RPC ?? '/rpc',
  window.location.origin,
).toString();

/** The devnet relay key. A published Besu development account, worthless. */
const DEVNET_RELAY_KEY =
  import.meta.env.VITE_SECUREX_RELAY_KEY ??
  '0x8f2a55949038a9610f50fb23b5883af3b4ecb3c3bb792cbcefbd1542c692be63';

interface Manifest {
  chainId: number;
  contracts: { escrow: string; token: string; dispenser: string };
  token: { symbol: string; decimals: number };
}

type Actor = 'buyer' | 'seller' | 'settlx';

interface Entry {
  at: number;
  actor: Actor;
  text: string;
  detail?: string;
  tx?: string;
}

type Phase =
  | 'idle' | 'keys' | 'creating' | 'funding'
  | 'awaiting-buyer' | 'awaiting-seller' | 'activating'
  | 'releasing' | 'settled' | 'failed';

const PHASE_LABEL: Record<Phase, string> = {
  idle: 'Not started',
  keys: 'Deriving the deal keys',
  creating: 'Opening the settlement',
  funding: 'Placing the funds in escrow',
  'awaiting-buyer': 'Waiting for the buyer to approve',
  'awaiting-seller': 'Waiting for the seller to approve',
  activating: 'Recording both approvals',
  releasing: 'Releasing to the seller',
  settled: 'Settled',
  failed: 'Stopped',
};

export default function SecurexSettlement() {
  const [manifest, setManifest] = useState<Manifest>();
  const [loadErr, setLoadErr] = useState<string>();
  const [passphrase, setPassphrase] = useState('');
  const [unlocked, setUnlocked] = useState(isUnlocked());

  const [commodity, setCommodity] = useState('Milling wheat');
  const [amount, setAmount] = useState('10');

  const [phase, setPhase] = useState<Phase>('idle');
  const [log, setLog] = useState<Entry[]>([]);
  const [dealId, setDealId] = useState<string>();
  const [addresses, setAddresses] = useState<{ buyer: string; seller: string; platform: string }>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    fetch(MANIFEST_URL)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${r.status} from ${MANIFEST_URL}`))))
      .then(setManifest)
      .catch((e: Error) => setLoadErr(e.message));
  }, []);

  const note = useCallback((actor: Actor, text: string, detail?: string, tx?: string) => {
    setLog((l) => [...l, { at: Date.now(), actor, text, detail, tx }]);
  }, []);

  const doUnlock = () => {
    try {
      unlock(passphrase);
      setUnlocked(true);
      setPassphrase('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const reset = () => {
    setPhase('idle'); setLog([]); setDealId(undefined);
    setAddresses(undefined); setError(undefined);
  };

  const run = async () => {
    if (!manifest) return;
    reset();
    setError(undefined);
    try {
      // The package's own helper, not a second provider built here. It
      // carries the connection handling the platform uses, and building a
      // parallel one is how a page ends up with different behaviour from the
      // service it is demonstrating.
      const provider = makeProvider(RPC_URL, manifest.chainId);
      const sx: Securex = connect({
        rpcUrl: RPC_URL, provider,
        escrow: manifest.contracts.escrow, token: manifest.contracts.token,
        registrarKey: DEVNET_RELAY_KEY, chainId: manifest.chainId,
      });

      // ---- 1. a wallet minted for this deal, on each side ----------------
      setPhase('keys');
      const id = ethers.hexlify(ethers.randomBytes(32));
      setDealId(id);
      // Each side derives its own key for THIS deal and no other. Same
      // passphrase here only because one tab cannot hold two people.
      const buyerId = await dealIdentity(`${id}:buyer`);
      const sellerId = await dealIdentity(`${id}:seller`);
      const platform = ethers.Wallet.createRandom();
      setAddresses({
        buyer: buyerId.address, seller: sellerId.address, platform: platform.address,
      });
      note('buyer', 'Derived a key for this deal', 'From a passphrase, in this browser. Nothing was stored and nothing was sent.');
      note('seller', 'Derived a key for this deal', 'A different key, for the same deal. Neither side can derive the other’s.');

      // The buyer needs the asset to escrow it. On a devnet that comes from
      // the faucet; in production it is a mirror token minted against a real
      // deposit, which is a different design entirely.
      const funder = new ethers.Wallet(DEVNET_RELAY_KEY, provider);
      const dispenser = new ethers.Contract(
        manifest.contracts.dispenser, ['function drip(address to)'], funder,
      );
      await (await dispenser.drip(buyerId.address, { gasPrice: 0, gasLimit: 250_000 })).wait();
      note('settlx', 'Buyer funded from the devnet faucet', 'Devnet only. Real funds arrive as a deposit, not a faucet.');

      // ---- 2. open the settlement ----------------------------------------
      setPhase('creating');
      const decimals = await sx.tokenDecimals();
      const total = ethers.parseUnits(amount.replace(/[^\d.]/g, '') || '0', decimals);
      // ethers.toUtf8Bytes, not Node's Buffer. Buffer does not exist in a
      // browser unless something polyfills it, and this page is the browser
      // half of the product -- so reaching for it fails at runtime rather
      // than at build time, which is exactly where this was found.
      const content = ethers.toUtf8Bytes(JSON.stringify({ commodity }));
      const created = await sx.createDeal({
        dealId: id,
        buyer: buyerId.address, seller: sellerId.address, platform: platform.address,
        total,
        deadline: BigInt(Math.floor(Date.now() / 1000) + 86_400),
        contentHash: ethers.keccak256(content),
        commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash],
        content,
      });
      note('settlx', 'Settlement opened on chain', 'SettlX relays. It is a party to the record, not a holder of the funds.', created.txHash);

      // ---- 3. fund --------------------------------------------------------
      setPhase('funding');
      // The one transaction a counterparty sends itself. `DealEscrow.fund`
      // pulls with `transferFrom(msg.sender, ...)`, so it has to come from the
      // account holding the tokens -- the platform cannot relay it without
      // first holding the buyer's funds, which is the thing the escrow exists
      // to prevent. Zero gas and an already-derived key mean the client just
      // submits it; there is no prompt and no funded account to arrange.
      const buyerWallet = (await dealWallet(`${id}:buyer`)).connect(provider);
      const funded = await sx.fundFrom(id, buyerWallet);
      note('buyer', `${amount} ${manifest.token.symbol} placed in escrow`, 'The only transaction a counterparty sends: the escrow pulls from the holder, so it must come from the buyer. Zero gas, no prompt.', funded.txHash);

      // ---- 4. both approve, and neither sends anything --------------------
      setPhase('awaiting-buyer');
      const act = await sx.activateDigest(id, 1n);
      const buyerSig = await signTypedDataForDeal(`${id}:buyer`, act.domain, act.types as never, act.value as never);
      note('buyer', 'Approved', 'A typed-data signature. No transaction, no fee, no wallet prompt.');

      setPhase('awaiting-seller');
      const sellerSig = await signTypedDataForDeal(`${id}:seller`, act.domain, act.types as never, act.value as never);
      note('seller', 'Approved', 'The same, from the seller’s own key.');

      setPhase('activating');
      const activated = await sx.activateDeal(id, 1n, [buyerSig, sellerSig]);
      note('settlx', 'Both approvals recorded', 'SettlX carried two signatures to the chain. It could not have supplied either.', activated.txHash);

      // ---- 5. release ------------------------------------------------------
      setPhase('releasing');
      const rel = await sx.releaseDigest(id, sellerId.address, total, 2n);
      const sellerRelease = await signTypedDataForDeal(`${id}:seller`, rel.domain, rel.types as never, rel.value as never);
      const platformRelease = await platform.signTypedData(rel.domain, rel.types as never, rel.value as never);

      // One signature is refused before two are accepted, on this deal, with
      // this signature. Shown because "two of three" is a claim the screen
      // would otherwise merely assert.
      const escrowRead = new ethers.Contract(
        manifest.contracts.escrow,
        ['function release(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)'],
        provider,
      );
      let refused = false;
      try {
        await escrowRead.release.staticCall(id, sellerId.address, total, 2n, [sellerRelease]);
      } catch { refused = true; }
      note('settlx', refused ? 'One signature alone was refused' : 'WARNING: one signature was NOT refused',
        refused
          ? 'Checked against the deployed contract, on this deal, a moment before two succeed.'
          : 'This should be impossible. Do not trust this deployment.');

      const released = await sx.releaseTo(id, sellerId.address, total, 2n, [platformRelease, sellerRelease]);
      note('seller', `Paid ${amount} ${manifest.token.symbol}`, 'Released on two approvals. No single party could have moved it.', released.txHash);

      const nonce = await provider.getTransactionCount(sellerId.address);
      note('seller', `Transactions sent by the seller: ${nonce}`,
        nonce === 0
          ? 'Zero. Paid without ever touching the network, holding gas, or approving a prompt.'
          : 'Expected zero. The seller should never need to send anything.');

      setPhase('settled');
      provider.destroy();
    } catch (e) {
      setError((e as Error).message);
      setPhase('failed');
    }
  };

  const busy = phase !== 'idle' && phase !== 'settled' && phase !== 'failed';

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-cream text-xl font-semibold">Settlement on SecureX</h1>
        <p className="text-cream-dim text-sm mt-1 max-w-2xl">
          One trade, shown from all three sides. The buyer and the seller each approve with a key
          derived for this deal alone; SettlX carries both to the chain and can release neither.
        </p>
      </header>

      <div className="panel-flat border-l-2 border-gold p-3 text-sm text-cream-dim">
        <strong className="text-cream">This page is playing the platform.</strong>{' '}
        The relay key that signs and pays for the transactions lives in this browser so the flow can
        be watched without the backend running. In production it is <code>deal-engine</code>&rsquo;s,
        server-side, and no browser ever holds it. Everything else here &mdash; the keys, the
        signatures, the escrow, the funds &mdash; is real and on the devnet.
      </div>

      {loadErr && (
        <div className="panel-flat p-3 text-sm">
          <p className="text-cream">No devnet manifest.</p>
          <p className="text-cream-dim mt-1">
            Tried <code>{MANIFEST_URL}</code>: {loadErr}. Nothing here can work until a deployment
            has happened, and guessing contract addresses would be worse than saying so.
          </p>
        </div>
      )}

      {!unlocked && (
        <div className="panel p-4 space-y-3">
          <div>
            <label className="label block">Signing passphrase</label>
            <p className="text-cream-dim text-xs mt-1 mb-2 max-w-xl">
              Every deal key follows from this string, so it is <strong>not</strong> your account
              password and it is never sent anywhere. It stays in this tab and is forgotten when you
              lock or close it.
            </p>
            <div className="flex gap-2">
              <input
                className="field flex-1"
                type="password"
                autoComplete="off"
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') doUnlock(); }}
                placeholder="a passphrase you have not used elsewhere"
              />
              <button className="btn-gold" onClick={doUnlock} disabled={!passphrase}>Unlock</button>
            </div>
          </div>
        </div>
      )}

      {unlocked && (
        <div className="panel p-4 space-y-3">
          <div className="flex flex-wrap gap-3">
            <div className="flex-1 min-w-0">
              <label className="label block">Commodity</label>
              <input className="field w-full" value={commodity}
                onChange={(e) => setCommodity(e.target.value)} disabled={busy} />
            </div>
            <div style={{ width: 160 }}>
              <label className="label block">
                Value ({manifest?.token.symbol ?? '—'})
              </label>
              <input className="field w-full" value={amount} inputMode="decimal"
                onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} disabled={busy} />
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button className="btn-gold" onClick={run} disabled={busy || !manifest}>
              {busy ? PHASE_LABEL[phase] + '…' : 'Settle this trade'}
            </button>
            {phase !== 'idle' && !busy && (
              <button className="btn" onClick={reset}>Clear</button>
            )}
            <button className="btn" onClick={() => { lock(); setUnlocked(false); reset(); }}>
              Lock
            </button>
            <span className="text-cream-dim text-sm">{PHASE_LABEL[phase]}</span>
          </div>
          {error && <p className="text-sm" style={{ color: 'rgb(var(--c-gold))' }}>{error}</p>}
        </div>
      )}

      {addresses && (
        <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
          <Party title="Buyer" role="Holds the funds and places them. Approves without sending."
            address={addresses.buyer} entries={log.filter((e) => e.actor === 'buyer')} />
          <Party title="SettlX" role="Relays both sides. Releases neither." accent
            address={addresses.platform} entries={log.filter((e) => e.actor === 'settlx')} />
          <Party title="Seller" role="Approves, is paid, never sends"
            address={addresses.seller} entries={log.filter((e) => e.actor === 'seller')} />
        </div>
      )}

      {dealId && (
        <p className="font-mono text-xs text-cream-dim truncate">deal {dealId}</p>
      )}
    </div>
  );
}

function Party({ title, role, address, entries, accent }: {
  title: string; role: string; address: string; entries: Entry[]; accent?: boolean;
}) {
  return (
    <div className="panel p-4 space-y-3" style={accent ? { borderColor: 'rgb(var(--c-gold) / 0.45)' } : undefined}>
      <div>
        <h2 className="text-cream font-medium">{title}</h2>
        <p className="text-cream-dim text-xs mt-0.5">{role}</p>
        <p className="font-mono text-xs text-cream-dim truncate mt-2" title={address}>{address}</p>
      </div>
      <div className="space-y-2">
        {entries.length === 0 && <p className="text-cream-dim text-xs">Nothing yet.</p>}
        {entries.map((e, i) => (
          <div key={i} className="panel-flat p-2">
            <p className="text-cream text-sm">{e.text}</p>
            {e.detail && <p className="text-cream-dim text-xs mt-1">{e.detail}</p>}
            {e.tx && (
              <p className="font-mono text-xs text-cream-dim truncate mt-1" title={e.tx}>{e.tx}</p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
