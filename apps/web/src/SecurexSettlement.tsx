import { useCallback, useEffect, useState } from 'react';
import { awaitReceipt, makeProvider } from '@settlx/securex';
import {
  readDeal, relayActivate, relayCreate, relayRelease, securexConfig,
} from './securex-api';
import { ethers } from 'ethers';
import { useTranslation } from 'react-i18next';
import { EscrowLookup } from './EscrowLookup';
import { relayRefusal } from './relay-refusal';
import { useSession } from './session';
import { dealIdentity, dealWallet, isUnlocked, signTypedDataForDeal } from './signing';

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
 * `signing.ts` — HKDF over the user's vault secret plus `settlx:deal:<id>`,
 * secp256k1, private half never leaving this tab.
 *
 * ## What is still not production, said plainly
 *
 * **The faucet.** The buyer is given tokens by the devnet dispenser. In
 * production a mirror token is minted against a real deposit, which is a
 * different design entirely and is not modelled here.
 *
 * **Both counterparties are one person.** Two parties would each have their
 * own vault in their own browser; one tab cannot. The keys are still
 * separately derived and separately held, which is the property being shown.
 *
 * What is NO LONGER pretend: the platform relay. Creating, activating and
 * releasing all go through `deal-engine`, which holds `REGISTRAR_ROLE` and
 * pays for the transactions. This page has no registrar key and could not
 * create a deal on its own.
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
  import.meta.env.VITE_SECUREX_RPC ?? `${import.meta.env.VITE_API_BASE ?? 'http://localhost:3000'}/v1/securex/rpc`,
  window.location.origin,
).toString();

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

/**
 * The escrow lookup for everyone; the walkthrough for SettlX operators only,
 * because it drives the chain from the browser and the SecureX ledger is read
 * by the platform alone (its JSON-RPC goes through /v1/securex/rpc).
 */
export default function SecurexSettlement() {
  const { session } = useSession();
  const settlx = session?.role === 'OPERATOR' && session?.institution === 'SETTLX';
  return (
    <div className="space-y-4">
      <EscrowLookup />
      {settlx && <Walkthrough />}
    </div>
  );
}

function Walkthrough() {
  const { t } = useTranslation();
  const [manifest, setManifest] = useState<Manifest>();
  const [loadErr, setLoadErr] = useState<string>();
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

  // The vault's lifecycle lives on the Key vault screen. This one only ever
  // asks whether it is open, and re-checks when the tab regains focus so a
  // user who unlocked in another tab is not told to go and do it again.
  useEffect(() => {
    const check = () => setUnlocked(isUnlocked());
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, []);

  const reset = () => {
    setPhase('idle'); setLog([]); setDealId(undefined);
    setAddresses(undefined); setError(undefined);
  };

  const run = async () => {
    if (!manifest) return;
    reset();
    setError(undefined);
    try {
      const cfg = await securexConfig();
      const provider = makeProvider(RPC_URL, cfg.chainId);

      // ---- 1. a wallet minted for this deal, on each side ----------------
      setPhase('keys');
      // A placeholder only for deriving this session's keys. The REAL deal id
      // comes back from the server, derived from the database row -- so the
      // key salts below are re-derived against it once it exists.
      const session = ethers.hexlify(ethers.randomBytes(16));
      const buyerId = await dealIdentity(`${session}:buyer`);
      const sellerId = await dealIdentity(`${session}:seller`);
      const platform = ethers.Wallet.createRandom();
      setAddresses({
        buyer: buyerId.address, seller: sellerId.address, platform: platform.address,
      });
      note('buyer', 'Derived a key for this deal', 'Derived from the vault secret in this browser. Nothing was stored and nothing was sent.');
      note('seller', 'Derived a key for this deal', 'A different key, for the same deal. Neither side can derive the other\u2019s.');

      // The buyer needs the asset before they can escrow it. On a devnet that
      // is the faucet; in production it is a mirror token minted against a
      // real deposit, which is a different design entirely.
      const buyerWallet = (await dealWallet(`${session}:buyer`)).connect(provider);
      const dispenser = new ethers.Contract(
        manifest.contracts.dispenser, ['function drip(address to)'], buyerWallet,
      );
      // awaitReceipt, not the ethers default: this chain produces a block
      // when a transaction arrives and then nothing for a day, so a waiter
      // that subscribes after that block hangs forever on a receipt already
      // on chain. The helper polls. See @settlx/securex/src/provider.ts.
      const dripTx = await dispenser.drip(buyerId.address, { gasPrice: 0, gasLimit: 250_000 });
      await awaitReceipt(provider, dripTx.hash);
      note('settlx', 'Buyer funded from the devnet faucet', 'Devnet only. Real funds arrive as a deposit, not a faucet.');

      // ---- 2. open the settlement, RELAYED BY THE PLATFORM ---------------
      setPhase('creating');
      const decimals = manifest.token.decimals;
      // One string for both: the deal row's price is what the release relay checks the release against.
      const price = amount.replace(/[^\d.]/g, '') || '0';
      const total = ethers.parseUnits(price, decimals);
      const content = ethers.toUtf8Bytes(JSON.stringify({ commodity }));
      const created = await relayCreate({
        buyer: buyerId.address, seller: sellerId.address, platform: platform.address,
        total: total.toString(),
        deadline: String(Math.floor(Date.now() / 1000) + 86_400),
        contentHash: ethers.keccak256(content),
        commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash],
        content: btoa(String.fromCharCode(...content)),
        reference: `SX-${new Date().toISOString().slice(0, 10)}-${session.slice(2, 8)}`,
        assetDescription: commodity,
        displayAmount: price,
      });
      // The server's id, derived from the row it just wrote. Everything after
      // this point uses it, including the typed data the escrow will check.
      const id = created.dealId;
      setDealId(id);
      note('settlx', 'Settlement opened on chain', `Relayed by deal-engine, which also recorded it as a deal. Its id is keccak256 of the database row, so either identifier finds the other.`, created.txHash);

      // ---- 3. fund -- the one call the platform cannot relay --------------
      setPhase('funding');
      const erc20 = new ethers.Contract(
        manifest.contracts.token,
        ['function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)'],
        buyerWallet,
      );
      const fmt = (v: bigint) => `${Number(ethers.formatUnits(v, decimals)).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${manifest.token.symbol}`;
      const toFund = BigInt(created.toFund);
      const buffer = BigInt(created.buffer);
      const fee = BigInt(created.fee);
      const buyerBefore = (await erc20.balanceOf(buyerId.address)) as bigint;
      if (buyerBefore < toFund) {
        // The faucet gives a fixed amount, and the buyer now owes the price
        // PLUS the guaranty fund. Without this the shortfall surfaces as a
        // revert from `fund` with no reason attached, mid-run -- worth saying
        // in words while it is still a matter of typing a smaller number.
        throw new Error(
          `The buyer holds ${fmt(buyerBefore)} and this deal needs ${fmt(toFund)} — the price plus the ${fmt(buffer)} guaranty fund. Try a value of ${fmt((buyerBefore * 10_000n) / 11_000n)} or less.`,
        );
      }

      // `toFund`, not `total`. The escrow pulls the price AND the guaranty
      // fund in one transfer, so an approval for the price alone makes `fund`
      // revert -- which it should: a deal funded for its goods and not for its
      // costs is one that cannot pay its inspector.
      const approveTx = await erc20.approve(cfg.escrow, toFund, { gasPrice: 0, gasLimit: 120_000 });
      await awaitReceipt(provider, approveTx.hash);
      const escrowAsBuyer = new ethers.Contract(
        cfg.escrow, ['function fund(bytes32 dealId)'], buyerWallet,
      );
      const fundTx = await escrowAsBuyer.fund(id, {
        gasPrice: 0, gasLimit: 250_000,
        // `latest`, not `pending`: `approve` is already mined and Besu's
        // pending count can still lag the receipt it just returned, which
        // makes `fund` reuse approve's nonce. The duplicate is dropped rather
        // than rejected, and the caller waits on a receipt that cannot come.
        nonce: await provider.getTransactionCount(buyerId.address, 'latest'),
      });
      await awaitReceipt(provider, fundTx.hash);
      note('buyer', `${fmt(toFund)} placed in escrow`, `The price of ${fmt(BigInt(created.total))} plus a ${fmt(buffer)} guaranty fund for the deal’s costs — the fee, inspection, customs. Whatever it does not need comes back. The only transaction a counterparty sends; zero gas, no prompt.`, fundTx.hash);

      // ---- 4. both approve, and neither sends anything --------------------
      //
      // The key SALT is `session`, not `id`. The addresses written into the
      // escrow were derived under `session` before the server had assigned a
      // chain id, so signing under anything else produces a signature from a
      // key the escrow has never heard of -- and the revert says "not a
      // party", which reads like an authorisation bug rather than a salt
      // mismatch. The chain id appears in the typed data's `dealId` field,
      // where the contract expects it, and nowhere else.
      const domain = {
        name: 'DealEscrow', version: '1', chainId: cfg.chainId, verifyingContract: cfg.escrow,
      };
      const ACTIVATE = { Activate: [{ name: 'dealId', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }] };

      setPhase('awaiting-buyer');
      const buyerSig = await signTypedDataForDeal(`${session}:buyer`, domain, ACTIVATE, { dealId: id, nonce: 1n });
      note('buyer', 'Approved', 'A typed-data signature, sent to the platform. No transaction, no fee, no wallet prompt.');

      setPhase('awaiting-seller');
      const sellerSig = await signTypedDataForDeal(`${session}:seller`, domain, ACTIVATE, { dealId: id, nonce: 1n });
      note('seller', 'Approved', 'The same, from the seller\u2019s own key.');

      setPhase('activating');
      const activated = await relayActivate(id, '1', [buyerSig, sellerSig]);
      note('settlx', 'Both approvals recorded', 'The platform carried two signatures to the chain. It could not have supplied either \u2014 the escrow recovers each signer itself.', activated.txHash);

      // Read from the chain, not taken from `created.fee`: the claim on the
      // page is that the escrow paid it, and only the token balance can say
      // that. The platform seat here is a key minted for this run, so its
      // whole balance is this deal's fee.
      const feeReceived = (await erc20.balanceOf(platform.address)) as bigint;
      note('settlx', `Platform fee received: ${fmt(feeReceived)}`,
        feeReceived === fee
          ? 'Two per cent of the price, paid out of the guaranty fund at the moment both sides signed \u2014 never out of the price, and not before the seller agreed.'
          : `Expected ${fmt(fee)}. The escrow paid something other than the fee the deal was created with.`);

      // ---- 5. release -----------------------------------------------------
      //
      // The deal is paid in one release, its milestone 1, so it is signed with
      // that milestone's release nonce (101, deal-engine securex/nonces.ts): the
      // relay takes no other, and pays only what that milestone's release pays.
      setPhase('releasing');
      const RELEASE_NONCE = 101n;
      const RELEASE = { Release: [
        { name: 'dealId', type: 'bytes32' }, { name: 'to', type: 'address' },
        { name: 'amount', type: 'uint256' }, { name: 'nonce', type: 'uint256' },
      ] };
      const relValue = { dealId: id, to: sellerId.address, amount: total, nonce: RELEASE_NONCE };
      const sellerRelease = await signTypedDataForDeal(`${session}:seller`, domain, RELEASE, relValue);
      const platformRelease = await platform.signTypedData(domain, RELEASE, relValue);

      // One signature refused, on this deal, with this signature, a moment
      // before two succeed. Asked as an eth_call so it consumes no nonce and
      // changes nothing: the question is what the CONTRACT does.
      const escrowRead = new ethers.Contract(
        cfg.escrow,
        ['function release(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)'],
        provider,
      );
      let refused = false;
      try {
        await escrowRead.release.staticCall(id, sellerId.address, total, RELEASE_NONCE, [sellerRelease]);
      } catch { refused = true; }
      note('settlx', refused ? 'One signature alone was refused' : 'WARNING: one signature was NOT refused',
        refused
          ? 'Checked against the deployed contract, on this deal, a moment before two succeed.'
          : 'This should be impossible. Do not trust this deployment.');

      const released = await relayRelease(id, sellerId.address, total.toString(), RELEASE_NONCE.toString(), [platformRelease, sellerRelease]);
      note('seller', `Paid ${amount} ${manifest.token.symbol}`, 'Released on two approvals. No single party could have moved it.', released.txHash);

      const onChain = await readDeal(id);
      note('settlx', `Deal state on chain: ${onChain.state}`, 'Read back from the contract through the platform, not from this page\u2019s own memory of what it did.');

      // What the guaranty fund did not spend, measured as the buyer's balance
      // against where it stood before funding. In this run the only cost is
      // the fee, so the buyer should end down exactly the price and the fee.
      const buyerAfter = (await erc20.balanceOf(buyerId.address)) as bigint;
      const returned = buyerAfter - (buyerBefore - toFund);
      note('buyer', `Unused guaranty fund returned: ${fmt(returned)}`,
        returned === buffer - fee
          ? `The fund was ${fmt(buffer)}; the fee took ${fmt(fee)} and the rest came back when the deal settled. Nothing of it was left in the escrow.`
          : `Expected ${fmt(buffer - fee)} back. Something other than the fee was taken from the fund.`);

      const nonce = await provider.getTransactionCount(sellerId.address);
      note('seller', `Transactions sent by the seller: ${nonce}`,
        nonce === 0
          ? 'Zero. Paid without ever touching the network, holding gas, or approving a prompt.'
          : 'Expected zero. The seller should never need to send anything.');

      setPhase('settled');
      provider.destroy();
    } catch (e) {
      setError(relayRefusal(e, t) ?? (e as Error).message);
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
        <strong className="text-cream">SettlX relays; it cannot approve.</strong>{' '}
        Creating, activating and releasing go through <code>deal-engine</code>, which holds
        the registrar role and pays for every transaction &mdash; which is why neither
        counterparty needs a wallet, gas, or a prompt. This page has no registrar key. What
        it sends is signatures the escrow recovers on chain by itself, so the platform
        could not have produced them.
      </div>

      <div className="panel-flat p-3 text-sm text-cream-dim">
        <strong className="text-cream">Still a demonstration in two ways.</strong>{' '}
        The buyer is funded by the devnet faucet; real funds arrive as a deposit. And both
        counterparties are you &mdash; two parties would each have their own vault in their
        own browser, and one tab cannot. The keys are still separately derived and
        separately held.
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
        <div className="panel p-4 space-y-2">
          <h2 className="text-cream font-medium">Your key vault is locked</h2>
          <p className="text-cream-dim text-sm max-w-xl">
            Deal keys derive from your vault secret, so this screen needs it open. Unlock it
            on the <strong className="text-cream">Key vault</strong> screen — that is also
            where you set one up, change the passphrase, and keep your recovery share.
          </p>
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
