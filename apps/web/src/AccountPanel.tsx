import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, ArrowUpFromLine, History } from 'lucide-react';
import { api } from './api';
import type { AccountAvailability, RailDeposit, RailNetwork, SecurexAccount, WithdrawalLeg } from './api';
import { securexRefusal } from './securex-sign';
import {
  ChooseWalletError, chooseWallet, chosenWalletName, depositFromWallet, hasWallet, listWallets, walletAddress, type WalletChoice,
} from './evm-wallet';
import { CopyText, TX_LINK } from './RailsPanel';
import { Spinner } from './components/Loading';
import { DepositProgress } from './DepositProgress';
import { fmtMoney } from './format';

/** How many destinations one withdrawal may be spread across (the server's limit too). */
const MAX_LEGS = 10;
const m = (v: string) => fmtMoney(v, 6);

/**
 * The company's SecureX account.
 *
 * Money comes in from another chain once: the company pays a deposit address
 * on that chain (a Stellar account opened for that deposit, or the Ethereum
 * deposit contract with the deposit's reference), the collateral stays on that
 * chain, and the balance here is credited, less 0.2%. Deals are funded from
 * this balance, and what a deal pays out comes back to it. Taking money out
 * goes to any chain, split over up to ten wallets (several on the same chain
 * if wanted), less 0.2%, confirmed with the passkey.
 */
export function AccountPanel() {
  const { t } = useTranslation();
  const [acct, setAcct] = useState<SecurexAccount | null>(null);
  const [avail, setAvail] = useState<AccountAvailability | null>(null);
  const [tab, setTab] = useState<'in' | 'out' | 'history'>('in');
  const [bring, setBring] = useState('');
  const [legs, setLegs] = useState<WithdrawalLeg[] | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [walletPick, setWalletPick] = useState<{ wallets: WalletChoice[]; retry: () => void } | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);
  // When this browser sent each deposit's payment: the tracker's clock starts there.
  const SENT_KEY = 'settlx.account.depositSentAt';
  const [sentAt, setSentAt] = useState<Record<string, number>>(() => {
    try { return JSON.parse(sessionStorage.getItem(SENT_KEY) ?? '{}'); } catch { return {}; }
  });
  // The wallet apps installed in this browser (EIP-6963): an Ethereum deposit
  // offers each one, rather than paying with whichever answered first.
  const [wallets, setWallets] = useState<WalletChoice[]>([]);
  useEffect(() => { void listWallets().then(setWallets).catch(() => {}); }, []);
  // When this browser saw each deposit credited: its finished tracker stays a minute.
  const [justCredited, setJustCredited] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!Object.keys(justCredited).length) return;
    const h = setTimeout(() => setJustCredited((m) => ({ ...m })), 61_000);
    return () => clearTimeout(h);
  }, [justCredited]);
  const markSent = (id: string) => setSentAt((m) => {
    const next = { ...m, [id]: m[id] ?? Date.now() };
    try { sessionStorage.setItem(SENT_KEY, JSON.stringify(next)); } catch { /* fine without */ }
    return next;
  });

  const refresh = useCallback(async () => {
    try { setAcct(await api.account()); } catch { /* shown as absent */ }
    try { setAvail(await api.accountAvailability()); } catch { /* no rails */ }
  }, []);
  useEffect(() => {
    void refresh();
    const h = setInterval(() => { void refresh(); }, 10_000);
    return () => clearInterval(h);
  }, [refresh]);

  const run = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(label); setError(''); setNote('');
    try {
      await fn();
      setWalletName(chosenWalletName());
      await refresh();
    } catch (e: any) {
      if (e instanceof ChooseWalletError) { setWalletPick({ wallets: e.wallets, retry: () => { void run(label, fn); } }); return; }
      setError(securexRefusal(e) ?? e?.body?.error ?? e?.shortMessage ?? e?.message ?? String(e));
    } finally { setBusy(''); }
  };

  if (!acct) return null;
  const rails = acct.rails;
  const railOf = (n: RailNetwork) => rails.find((r) => r.network === n);
  const availableOn = (n: RailNetwork) => Number(avail?.availability.find((a) => a.network === n)?.available ?? 0);
  const nowOn = (n: RailNetwork) => avail?.availability.find((a) => a.network === n)?.now ?? '0';
  const fed = rails.filter((r) => availableOn(r.network) > 0);
  const proposed: WithdrawalLeg[] = avail?.proposal
    ? avail.proposal.map((l) => ({ network: l.network, destination: '', amount: l.amount }))
    : fed.length ? [{ network: fed[0].network, destination: '', amount: '' }] : [];
  const shown = legs ?? proposed;
  const setLeg = (i: number, patch: Partial<WithdrawalLeg>) => setLegs(shown.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const total = shown.reduce((s, l) => s + (Number(l.amount) || 0), 0);
  // Only the latest deposit, and only until it is credited (plus a minute to
  // see it finish): once done it belongs to History.
  const latest = acct.deposits[0];
  const latestOpen = latest && latest.status !== 'CREDITED' ? latest : null;
  const latestJustDone = latest && latest.status === 'CREDITED' && justCredited[latest.id]
    && Date.now() - justCredited[latest.id] < 60_000 ? latest : null;

  const depositCard = (d: RailDeposit) => {
    const rail = railOf(d.network);
    const code = rail?.asset.code ?? 'USDC';
    return (
      <div key={d.id} className="rounded-xl border border-ink-600 p-4 text-sm space-y-2">
        <p className="text-cream-dim text-xs">{t(`rails.railName.${d.network}`)} · {new Date(d.createdAt).toLocaleString()}</p>
        {d.network === 'stellar-testnet' ? (
          <>
            <p>{t('rails.sendExactly', { amount: m(d.amount), asset: code })}</p>
            <p className="text-cream-dim">{t('rails.toAccount')} <CopyText value={d.address} /></p>
            <p className="text-cream-dim">{t('rails.assetIssuer', { asset: code })} <CopyText value={rail?.asset.issuer ?? ''} /></p>
          </>
        ) : (
          <>
            <p>{t('rails.sepoliaDeposit', { amount: m(d.amount), asset: code })}</p>
            {wallets.length > 0 && <p className="text-cream-dim text-xs">{t('account.chooseWalletApp')}</p>}
            <div className="flex flex-wrap gap-2">
              {wallets.map((w) => (
                <button key={w.rdns} disabled={!!busy} className={`${chosenWalletName() === w.name ? 'btn-gold' : 'btn'} text-sm inline-flex items-center gap-2`}
                  onClick={() => run(`wallet-${d.id}-${w.rdns}`, async () => {
                    chooseWallet(w.rdns);
                    markSent(d.id);
                    const tx = await depositFromWallet({ chainId: d.chainId!, token: d.token!, escrow: d.escrow!, reference: d.address, amountUnits: d.amountUnits });
                    setNote(t('rails.walletDeposited', { tx }));
                  })}>
                  {busy === `wallet-${d.id}-${w.rdns}` ? <Spinner size={13} /> : (
                    <>
                      {w.icon && <img src={w.icon} alt="" className="w-4 h-4" />}
                      {t('account.payWith', { name: w.name })}
                      {chosenWalletName() === w.name && <span className="text-[10px] opacity-70">· {t('account.lastUsed')}</span>}
                    </>
                  )}
                </button>
              ))}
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
        <p className="text-cream-dim">{t('account.feeNote', { fee: m(d.fee), net: m(d.net), asset: code })}</p>
        {Number(d.received) > 0 && <p>{t('rails.received', { received: m(d.received), asset: code })}</p>}
        <DepositProgress depositId={d.id} network={d.network} sentAt={sentAt[d.id]}
          onCredited={() => { setJustCredited((m) => ({ ...m, [d.id]: Date.now() })); void refresh(); }} />
        {rail?.devnet && !sentAt[d.id] && (
          <button disabled={!!busy} className="btn text-sm"
            onClick={() => { markSent(d.id); void run(`devnet-${d.id}`, async () => { await api.accountDevnetPay(d.id); }); }}>
            {busy === `devnet-${d.id}` ? <Spinner size={13} /> : t('rails.devnetPay')}
          </button>
        )}
      </div>
    );
  };

  const tabBtn = (k: typeof tab, icon: React.ReactNode, label: string) => (
    <button className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm ${tab === k ? 'bg-gold/15 text-gold' : 'text-cream-dim hover:text-cream'}`}
      onClick={() => setTab(k)}>{icon}{label}</button>
  );

  return (
    <section className="panel p-6 space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-cream text-lg">{t('account.title')}</h2>
          <p className="text-cream-dim text-sm">{t('account.subtitle')}</p>
        </div>
        <div className="text-right">
          <p className="text-cream-dim text-xs uppercase tracking-wider">{t('account.balance')}</p>
          <p className="text-2xl text-cream">{m(acct.balance)} <span className="text-base text-cream-dim">USDC</span></p>
        </div>
      </div>
      <div className="flex flex-wrap gap-1 border-b border-ink-600 pb-2">
        {tabBtn('in', <ArrowDownToLine size={14} />, t('account.bringIn'))}
        {tabBtn('out', <ArrowUpFromLine size={14} />, t('account.takeOut'))}
        {tabBtn('history', <History size={14} />, t('account.history'))}
      </div>

      {tab === 'in' && (
        <div className="space-y-3">
          <p className="text-cream-dim text-sm">{t('account.bringInHint', { fee: (acct.depositFeeBps / 100).toFixed(1) })}</p>
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-sm">
              <span className="text-cream-dim">{t('account.amountToSend', { asset: 'USDC' })}</span>
              <input className="field w-44" value={bring} inputMode="decimal" placeholder="10000"
                onChange={(e) => setBring(e.target.value.trim())} />
            </label>
            {rails.map((r) => (
              <button key={r.network} disabled={!!busy || !(Number(bring) > 0)} className="btn-gold"
                onClick={() => run(`open-${r.network}`, async () => { await api.openAccountDeposit(r.network, bring); setBring(''); })}>
                {busy === `open-${r.network}` ? <Spinner size={13} /> : t(`account.from.${r.network}`)}
              </button>
            ))}
            {acct.devnet && (
              <button disabled={!!busy} className="btn text-sm"
                onClick={() => run('topup', async () => { const r = await api.accountDevnetTopup(); setNote(t('account.toppedUp', { amount: m(r.amount) })); })}>
                {busy === 'topup' ? <Spinner size={13} /> : t('account.devnetTopup')}
              </button>
            )}
          </div>
          {latestOpen && depositCard(latestOpen)}
          {latestJustDone && (
            <DepositProgress key={`done-${latestJustDone.id}`} depositId={latestJustDone.id} network={latestJustDone.network} sentAt={sentAt[latestJustDone.id]} />
          )}
        </div>
      )}

      {tab === 'out' && (
        <div className="space-y-3">
          <p className="text-cream-dim text-sm">{t('account.takeOutHint', { max: MAX_LEGS, fee: (acct.withdrawFeeBps / 100).toFixed(1) })}</p>
          {Number(acct.balance) > 0 ? (
            <>
              <ul className="text-sm space-y-0.5">
                {rails.map((r) => (
                  <li key={r.network} className={availableOn(r.network) > 0 ? '' : 'text-cream-dim/60'}>
                    {availableOn(r.network) > 0
                      ? t('rails.availableOn', { rail: t(`rails.railName.${r.network}`), amount: m(String(availableOn(r.network))), asset: 'USDC' })
                      : t('rails.nothingOn', { rail: t(`rails.railName.${r.network}`) })}
                    {availableOn(r.network) > Number(nowOn(r.network)) && <span className="text-cream-dim"> · {t('rails.nowAndLater', { now: m(nowOn(r.network)) })}</span>}
                  </li>
                ))}
              </ul>
              <p className="text-cream-dim text-xs">{avail?.proposal ? t('rails.proposedSplit') : t('rails.noProposal')}</p>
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
                        <button className="btn text-sm" disabled={!!busy} onClick={() => setLegs(shown.filter((_, j) => j !== i))}>{t('rails.removeLeg')}</button>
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
                      network: (fed.find((r) => !shown.some((x) => x.network === r.network)) ?? fed[0]).network,
                      destination: '', amount: String(Math.max(0, Number(acct.balance) - total) || ''),
                    }])}>
                    {t('rails.addLeg')}
                  </button>
                )}
                {legs && avail?.proposal && <button className="btn text-sm" disabled={!!busy} onClick={() => setLegs(null)}>{t('rails.useProposal')}</button>}
                <span className="text-sm text-cream-dim">
                  {t('rails.totalLine', { total: m(String(total)), net: m(String(total * (1 - acct.withdrawFeeBps / 10_000))), asset: 'USDC' })}
                  {Number(acct.balance) - total > 0.0000005 && <> · {t('account.leftInAccount', { left: m(String(Number(acct.balance) - total)), asset: 'USDC' })}</>}
                </span>
                <button disabled={!!busy || !shown.length || shown.some((l) => !l.destination || !(Number(l.amount) > 0))} className="btn-gold ml-auto"
                  onClick={() => run('withdraw', async () => { await api.accountWithdraw(shown); setLegs(null); setNote(t('account.withdrawSent')); })}>
                  {busy === 'withdraw' ? <Spinner size={13} /> : t('rails.withdraw')}
                </button>
              </div>
              <p className="text-cream-dim text-xs">{t('account.withdrawNote')}</p>
            </>
          ) : <p className="text-sm text-cream-dim">{t('account.nothingToTake')}</p>}
          {acct.withdrawals.length > 0 && (
            <ul className="text-sm space-y-1.5">
              {acct.withdrawals.map((w) => (
                <li key={w.id}>
                  {t(`rails.status.${w.status}`)} — {t('rails.withdrawalLine', { amount: m(w.amount), net: m(w.net), asset: 'USDC' })}{' '}
                  <span className="text-cream-dim">{t(`rails.railName.${w.network}`)}</span>{' '}
                  <span className="font-mono text-xs">{w.destination.slice(0, 6)}…{w.destination.slice(-4)}</span>
                  {w.payTx && /^(0x)?[0-9a-f]{64}$/i.test(w.payTx) && <> · <a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer" href={TX_LINK[w.network](w.payTx)}>{t('dealDetail.tx')}</a></>}
                  {w.status === 'FAILED' && w.error && <span className="text-red-600 dark:text-red-400"> · {w.error}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'history' && (
        acct.entries.length === 0 ? <p className="text-sm text-cream-dim">{t('account.noHistory')}</p> : (
          <ul className="text-sm divide-y divide-ink-600/60">
            {acct.entries.map((e) => (
              <li key={e.id} className="py-2 flex flex-wrap items-baseline gap-x-3">
                <span className="text-cream-dim text-xs w-36">{new Date(e.at).toLocaleString()}</span>
                <span className="flex-1">
                  {t(`account.kind.${e.kind}`)}
                  {e.deal?.reference && <span className="text-cream-dim"> · {e.deal.reference}</span>}
                  {e.network && <span className="text-cream-dim"> · {t(`rails.railName.${e.network}`)}</span>}
                </span>
                <span className={Number(e.amount) < 0 ? 'text-cream' : 'text-emerald-700 dark:text-emerald-300'}>
                  {Number(e.amount) > 0 ? '+' : ''}{m(e.amount)}
                </span>
              </li>
            ))}
          </ul>
        )
      )}

      {walletPick && (
        <div className="rounded-xl border border-ink-600 p-4 text-sm space-y-2">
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
        <p className="text-cream-dim text-xs">
          {t('rails.usingWallet', { name: walletName })}{' '}
          <button className="text-gold hover:text-gold-soft" onClick={() => { chooseWallet(''); setWalletName(null); }}>{t('rails.changeWallet')}</button>
        </p>
      )}
      {note && <p className="text-sm">{note}</p>}
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}
