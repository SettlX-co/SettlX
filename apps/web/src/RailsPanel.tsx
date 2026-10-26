import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, ArrowUpFromLine, Copy } from 'lucide-react';
import { api } from './api';
import type { Deal, DealFunding, DealWithdrawals, RailDeposit, RailNetwork, WithdrawalLeg } from './api';
import { securexRefusal, signErase, signWithdrawalLegs, withDealKey } from './securex-sign';
import {
  ChooseWalletError, chooseWallet, chosenWalletName, depositFromWallet, hasWallet, walletAddress, type WalletChoice,
} from './evm-wallet';
import { Spinner } from './components/Loading';
import { fmtMoney } from './format';

/** How many destinations one withdrawal may be spread across (the server's limit too). */
const MAX_LEGS = 10;

/** Money as the app shows it, keeping every decimal an amount to send has. */
const m = (v: string) => fmtMoney(v, 6);

/**
 * Real money onto a SecureX deal, and back off it.
 *
 * The buyer funds the deal from Stellar (paying an account opened for that
 * one deposit) or from an Ethereum wallet on Sepolia (depositing with the
 * deposit's reference); what lands is credited, less 0.2%, to their deal
 * address, and the deal is funded from there when they approve finalisation.
 * Either party withdraws what their deal address holds to Stellar or to an
 * Ethereum address, less 0.2%, signing with their vault.
 */

const TX_LINK: Record<RailNetwork, (tx: string) => string> = {
  'stellar-testnet': (tx) => `https://stellar.expert/explorer/testnet/tx/${tx}`,
  'ethereum-sepolia': (tx) => `https://sepolia.etherscan.io/tx/${tx}`,
};

function CopyText({ value }: { value: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-xs break-all">
      {value}
      <button type="button" className="text-gold hover:text-gold-soft shrink-0" title="Copy"
        onClick={() => void navigator.clipboard?.writeText(value)}>
        <Copy size={12} />
      </button>
    </span>
  );
}

export function RailsPanel({ deal, me }: { deal: Deal; me: 'BUYER' | 'SELLER' }) {
  const { t } = useTranslation();
  const [funding, setFunding] = useState<DealFunding | null>(null);
  const [mine, setMine] = useState<DealWithdrawals | null>(null);
  const [needsKey, setNeedsKey] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  // How much the buyer brings through the next rail they open (default: what is missing).
  const [bring, setBring] = useState('');
  // The withdrawal being prepared: one leg per rail, pre-filled with the proposed split.
  const [legs, setLegs] = useState<WithdrawalLeg[] | null>(null);
  // Several wallet extensions installed and none chosen: the list to pick
  // from, and the action to carry on with once one is picked.
  const [walletPick, setWalletPick] = useState<{ wallets: WalletChoice[]; retry: () => void } | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const f = await api.securexDeposits(deal.id);
      setFunding(f);
      // "Payment sent, waiting" has said its piece once the deposit is in.
      if (f.deposits.some((d) => d.status === 'CREDITED')) setNote((n) => (n === t('rails.devnetSent') ? '' : n));
    } catch { /* shown as absent */ }
    try {
      setMine(await api.securexWithdrawals(deal.id));
      setNeedsKey(false);
    } catch (e: any) {
      if (e?.body?.code === 'DEAL_KEY_REQUIRED') setNeedsKey(true);
    }
  }, [deal.id, t]);

  useEffect(() => {
    void refresh();
    const h = setInterval(() => { void refresh(); }, 10_000);
    return () => clearInterval(h);
  }, [refresh]);

  const run = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(label);
    setError('');
    setNote('');
    try {
      await fn();
      setWalletName(chosenWalletName());
      await refresh();
    } catch (e: any) {
      if (e instanceof ChooseWalletError) {
        setWalletPick({ wallets: e.wallets, retry: () => { void run(label, fn); } });
        return;
      }
      setError(securexRefusal(e) ?? e?.body?.error ?? e?.shortMessage ?? e?.message ?? String(e));
    } finally {
      setBusy('');
    }
  };

  if (!funding?.rails.length) return null;
  const rails = funding.rails;
  const railOf = (n: RailNetwork) => rails.find((r) => r.network === n);
  const openDeposit = funding.deposits.find((d) => d.status !== 'CREDITED');
  const availableOn = (n: RailNetwork) => Number(mine?.availability.find((a) => a.network === n)?.available ?? 0);
  const fed = rails.filter((r) => availableOn(r.network) > 0);
  // The legs on screen: what the user is editing, else the proposed split,
  // else one leg on the rail that can pay the most.
  const proposed: WithdrawalLeg[] = mine?.proposal
    ? mine.proposal.map((l) => ({ network: l.network, destination: '', amount: l.amount }))
    : fed.length ? [{ network: fed[0].network, destination: '', amount: '' }] : [];
  const shown = legs ?? proposed;
  const setLeg = (i: number, patch: Partial<WithdrawalLeg>) =>
    setLegs(shown.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const total = shown.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const shortfall = Number(funding.shortfall);
  const showFunding = me === 'BUYER' && (shortfall > 0 || funding.deposits.length > 0)
    && ['DRAFT', 'PROPOSED', 'ACCEPTED'].includes(String(deal.state));

  const depositCard = (d: RailDeposit) => {
    const rail = railOf(d.network);
    const code = rail?.asset.code ?? 'USDC';
    if (d.status === 'CREDITED') {
      return <p>{t('rails.depositCredited', { credited: m(d.credited), asset: code })}</p>;
    }
    return (
      <>
        {d.network === 'stellar-testnet' ? (
          <>
            <p>{t('rails.sendExactly', { amount: m(d.amount), asset: code })}</p>
            <p className="text-cream-dim">{t('rails.toAccount')} <CopyText value={d.address} /></p>
            <p className="text-cream-dim">{t('rails.assetIssuer', { asset: code })} <CopyText value={rail?.asset.issuer ?? ''} /></p>
          </>
        ) : (
          <>
            <p>{t('rails.sepoliaDeposit', { amount: m(d.amount), asset: code })}</p>
            <div className="flex flex-wrap gap-2">
              <button disabled={!!busy || !hasWallet()} className="btn-gold text-sm"
                onClick={() => run('wallet-deposit', async () => {
                  const tx = await depositFromWallet({
                    chainId: d.chainId!, token: d.token!, escrow: d.escrow!, reference: d.address, amountUnits: d.amountUnits,
                  });
                  setNote(t('rails.walletDeposited', { tx }));
                })}>
                {busy === 'wallet-deposit' ? <Spinner size={13} /> : t('rails.payFromWallet')}
              </button>
              {rail?.devnet && hasWallet() && (
                <button disabled={!!busy} className="btn text-sm"
                  onClick={() => run('test-usdc', async () => {
                    const r = await api.sepoliaTestUsdc(await walletAddress(d.chainId!));
                    setNote(t('rails.testUsdcSent', { amount: r.amount }));
                  })}>
                  {busy === 'test-usdc' ? <Spinner size={13} /> : t('rails.getTestUsdc')}
                </button>
              )}
            </div>
            {!hasWallet() && <p className="text-cream-dim text-xs">{t('rails.noWallet')}</p>}
            <p className="text-cream-dim text-xs">
              {t('rails.sepoliaDetails')} <CopyText value={d.escrow ?? ''} /> · {t('rails.reference')} <CopyText value={d.address} /> · {t('rails.token')} <CopyText value={d.token ?? ''} />
            </p>
          </>
        )}
        <p className="text-cream-dim">{t('rails.feeNote', { fee: m(d.fee), net: m(d.net), asset: code })}</p>
        {Number(d.received) > 0 && <p>{t('rails.received', { received: m(d.received), asset: code })}</p>}
        {rail?.devnet && (
          <button disabled={!!busy} className="btn text-sm"
            onClick={() => run('devnet-pay', async () => {
              await api.devnetPayDeposit(deal.id, d.id);
              setNote(t('rails.devnetSent'));
            })}>
            {busy === 'devnet-pay' ? <Spinner size={13} /> : t('rails.devnetPay')}
          </button>
        )}
      </>
    );
  };

  return (
    <section className="panel p-6 lc-noprint">
      <h3 className="text-lg mb-1">{t('rails.heading')}</h3>
      <p className="text-cream-dim text-sm">{t('rails.subtitleBoth')}</p>
      <div className="hr-gold !mx-0 !my-4" />

      {showFunding && (
        <div className="space-y-3">
          <h4 className="font-medium flex items-center gap-1.5"><ArrowDownToLine size={15} className="text-gold" />{t('rails.fundHeading')}</h4>
          <p className="text-sm">{t('rails.position', { balance: m(funding.balance), needed: m(funding.needed), asset: 'USDC' })}</p>
          {Number(funding.missing) > 0 && (
            <div className="space-y-2">
              {openDeposit && <p className="text-cream-dim text-sm">{t('rails.splitHint', { missing: m(funding.missing), asset: 'USDC' })}</p>}
              <div className="flex flex-wrap items-end gap-2">
                <label className="text-sm">
                  <span className="text-cream-dim">{t('rails.bringAmount', { asset: 'USDC' })}</span>
                  <input className="field w-44" value={bring} inputMode="decimal" placeholder={funding.missing}
                    onChange={(e) => setBring(e.target.value.trim())} />
                </label>
                {rails.map((r) => (
                  <button key={r.network} disabled={!!busy} className="btn-gold"
                    onClick={() => run(`open-${r.network}`, async () => {
                      await withDealKey(deal.id, () => api.openSecurexDeposit(deal.id, r.network, bring || undefined));
                      setBring('');
                    })}>
                    {busy === `open-${r.network}` ? <Spinner size={13} /> : t(`rails.open.${r.network}`)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {funding.deposits.map((d) => (
            <div key={d.id} className="rounded-xl border border-ink-600 p-4 text-sm space-y-2">{depositCard(d)}</div>
          ))}
          {shortfall === 0 && funding.deposits.length > 0 && <p className="text-sm">{t('rails.readyToFinalise')}</p>}
        </div>
      )}

      <div className={showFunding ? 'mt-6 space-y-3' : 'space-y-3'}>
        <h4 className="font-medium flex items-center gap-1.5"><ArrowUpFromLine size={15} className="text-gold" />{t('rails.withdrawHeadingAny')}</h4>
        {needsKey && (
          <button disabled={!!busy} className="btn text-sm"
            onClick={() => run('key', () => withDealKey(deal.id, () => api.securexWithdrawals(deal.id)))}>
            {t('rails.showBalance')}
          </button>
        )}
        {mine && (
          <>
            <p className="text-sm">{t('rails.youHold', { balance: m(mine.balance), asset: 'USDC' })}</p>
            {Number(mine.balance) > 0 && (
              <>
                <ul className="text-sm space-y-0.5">
                  {rails.map((r) => (
                    <li key={r.network} className={availableOn(r.network) > 0 ? '' : 'text-cream-dim/60'}>
                      {availableOn(r.network) > 0
                        ? t('rails.availableOn', { rail: t(`rails.railName.${r.network}`), amount: m(String(availableOn(r.network))), asset: 'USDC' })
                        : t('rails.nothingOn', { rail: t(`rails.railName.${r.network}`) })}
                      {availableOn(r.network) > Number(mine?.availability.find((a) => a.network === r.network)?.now ?? 0) && (
                        <span className="text-cream-dim"> · {t('rails.nowAndLater', { now: m(mine?.availability.find((a) => a.network === r.network)?.now ?? '0') })}</span>
                      )}
                    </li>
                  ))}
                </ul>
                <p className="text-cream-dim text-xs">{mine.proposal ? t('rails.proposedSplit') : t('rails.noProposal')}</p>
                {shown.map((l, i) => {
                  const rail = railOf(l.network);
                  return (
                    <div key={i} className="rounded-xl border border-ink-600 p-3 space-y-2">
                      <div className="grid gap-2 sm:grid-cols-[11rem_1fr_9rem_auto] items-end">
                        <label className="text-sm">
                          <span className="text-cream-dim">{t('rails.railLabel')}</span>
                          <select className="field w-full" value={l.network}
                            onChange={(e) => setLeg(i, { network: e.target.value as RailNetwork, destination: '' })}>
                            {fed.map((r) => <option key={r.network} value={r.network}>{t(`rails.railName.${r.network}`)}</option>)}
                          </select>
                        </label>
                        <label className="text-sm">
                          <span className="text-cream-dim">{t(`rails.destinationFor.${l.network}`)}</span>
                          <input className="field w-full font-mono text-xs" value={l.destination}
                            placeholder={l.network === 'stellar-testnet' ? 'G...' : '0x...'}
                            onChange={(e) => setLeg(i, { destination: e.target.value.trim() })} />
                        </label>
                        <label className="text-sm">
                          <span className="text-cream-dim">{t('rails.amount', { asset: 'USDC' })}</span>
                          <input className="field w-full" value={l.amount} inputMode="decimal"
                            onChange={(e) => setLeg(i, { amount: e.target.value.trim() })} />
                        </label>
                        {shown.length > 1 && (
                          <button className="btn text-sm" disabled={!!busy} onClick={() => setLegs(shown.filter((_, j) => j !== i))}>
                            {t('rails.removeLeg')}
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {l.network === 'stellar-testnet' && rail?.devnet && (
                          <button disabled={!!busy} className="btn text-sm"
                            onClick={() => run(`test-account-${i}`, async () => setLeg(i, { destination: (await api.stellarTestAccount()).account }))}>
                            {busy === `test-account-${i}` ? <Spinner size={13} /> : t('rails.testAccount')}
                          </button>
                        )}
                        {l.network === 'ethereum-sepolia' && hasWallet() && (
                          <button disabled={!!busy} className="btn text-sm"
                            onClick={() => run(`my-wallet-${i}`, async () => setLeg(i, { destination: await walletAddress(rail!.chainId!) }))}>
                            {busy === `my-wallet-${i}` ? <Spinner size={13} /> : t('rails.useMyWallet')}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
                <div className="flex flex-wrap items-center gap-2">
                  {fed.length > 0 && shown.length < MAX_LEGS && (
                    <button className="btn text-sm" disabled={!!busy}
                      onClick={() => setLegs([...shown, {
                        // A rail not used yet if there is one, else the first fed rail again.
                        network: (fed.find((r) => !shown.some((l) => l.network === r.network)) ?? fed[0]).network,
                        destination: '',
                        amount: String(Math.max(0, Number(mine.balance) - total) || ''),
                      }])}>
                      {t('rails.addLeg')}
                    </button>
                  )}
                  {legs && mine.proposal && (
                    <button className="btn text-sm" disabled={!!busy} onClick={() => setLegs(null)}>{t('rails.useProposal')}</button>
                  )}
                  <span className="text-sm text-cream-dim">
                    {t('rails.totalLine', { total: m(String(total)), net: m(String(total * (1 - (mine.withdrawFeeBps ?? 20) / 10_000))), asset: 'USDC' })}
                    {Number(mine.balance) - total > 0.0000005 && <> · {t('rails.leftToAllocate', { left: m(String(Number(mine.balance) - total)), asset: 'USDC' })}</>}
                  </span>
                  <button disabled={!!busy || !shown.length || shown.some((l) => !l.destination || !(Number(l.amount) > 0))} className="btn-gold ml-auto"
                    onClick={() => run('withdraw', async () => {
                      const { body } = await signWithdrawalLegs(deal.id, shown);
                      await api.requestWithdrawals(deal.id, body);
                      setLegs(null);
                    })}>
                    {busy === 'withdraw' ? <Spinner size={13} /> : t('rails.withdraw')}
                  </button>
                </div>
                <p className="text-cream-dim text-xs">{t('rails.withdrawNoteSplit')}</p>
              </>
            )}
            {mine.withdrawals.length > 0 && (
              <ul className="text-sm space-y-1.5">
                {mine.withdrawals.map((w) => (
                  <li key={w.id}>
                    {t(`rails.status.${w.status}`)} — {t('rails.withdrawalLine', { amount: m(w.amount), net: m(w.net), asset: 'USDC' })}{' '}
                    <span className="font-mono text-xs">{w.destination.slice(0, 6)}…{w.destination.slice(-4)}</span>
                    {w.payTx && /^(0x)?[0-9a-f]{64}$/i.test(w.payTx) && <> · <a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer" href={TX_LINK[w.network](w.payTx)}>{t('dealDetail.tx')}</a></>}
                    {w.status === 'FAILED' && w.error && <span className="text-red-600 dark:text-red-400"> · {w.error}</span>}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      {funding?.eraseEnabled && ['COMPLETED', 'RELEASED', 'REFUNDED'].includes(String(deal.state)) && mine && Number(mine.balance) === 0
        && !mine.withdrawals.some((w) => w.status === 'REQUESTED' || w.status === 'BURNED') && (
        <div className="mt-6 space-y-2">
          <h4 className="font-medium">{t('rails.eraseHeading')}</h4>
          <p className="text-cream-dim text-sm">{t('rails.eraseBody')}</p>
          <button disabled={!!busy} className="btn border-red-500/40 hover:border-red-400 hover:text-red-300 text-sm"
            onClick={() => run('erase', async () => { await signErase(deal.id); setNote(t('rails.eraseAsked')); })}>
            {busy === 'erase' ? <Spinner size={13} /> : t('rails.eraseNow')}
          </button>
        </div>
      )}

      {walletPick && (
        <div className="mt-4 rounded-xl border border-ink-600 p-4 text-sm space-y-2">
          <p>{t('rails.chooseWallet')}</p>
          <div className="flex flex-wrap gap-2">
            {walletPick.wallets.map((w) => (
              <button key={w.rdns} className="btn text-sm inline-flex items-center gap-2"
                onClick={() => { chooseWallet(w.rdns); const go = walletPick.retry; setWalletPick(null); go(); }}>
                {w.icon && <img src={w.icon} alt="" className="w-4 h-4" />}{w.name}
              </button>
            ))}
            <button className="btn text-sm" onClick={() => setWalletPick(null)}>{t('common.cancel')}</button>
          </div>
        </div>
      )}
      {walletName && (
        <p className="mt-3 text-cream-dim text-xs">
          {t('rails.usingWallet', { name: walletName })}{' '}
          <button className="text-gold hover:text-gold-soft" onClick={() => { chooseWallet(''); setWalletName(null); }}>{t('rails.changeWallet')}</button>
        </p>
      )}
      {note && <p className="mt-4 text-sm">{note}</p>}
      {error && <p className="mt-4 text-sm text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}
