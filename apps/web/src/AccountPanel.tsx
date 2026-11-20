import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, ArrowUpFromLine, History } from 'lucide-react';
import { api, isSecurexAccount } from './api';
import type { AccountAvailability, RailNetwork, SecurexAccount, WithdrawalLeg } from './api';
import { securexRefusal } from './securex-sign';
import {
  ChooseWalletError, chooseWallet, chosenWalletName, hasWallet, walletAddress, wrongChainText, type WalletChoice,
} from './evm-wallet';
import { Spinner } from './components/Loading';
import { BringIn } from './BringIn';
import { WithdrawProgress } from './WithdrawProgress';
import { fmtMoney } from './format';
import { railKey, railLabel } from './rail-names';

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
  const [legs, setLegs] = useState<WithdrawalLeg[] | null>(null);
  // Retrait shows the form, or -- while a withdrawal is under way -- only its
  // tracker; once it is all done, a summary and "New withdrawal".
  const [following, setFollowing] = useState<boolean | null>(null);
  const [finished, setFinished] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [walletPick, setWalletPick] = useState<{ wallets: WalletChoice[]; retry: () => void } | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const a = await api.account();
      // A public customer has no account to show.
      setAcct(isSecurexAccount(a) ? a : null);
    } catch { /* shown as absent */ }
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
      setError(securexRefusal(e) ?? wrongChainText(e, t) ?? e?.body?.error ?? e?.shortMessage ?? e?.message ?? String(e));
    } finally { setBusy(''); }
  };

  // A public customer's answer carries no account (refresh keeps it null): nothing to show.
  if (!acct) return null;
  if (following === null) {
    const latest = acct.withdrawals[0];
    // First look: a withdrawal still on its way is followed, not hidden behind a form.
    if (latest && ['REQUESTED', 'BURNED', 'STUCK'].includes(latest.status)) setFollowing(true);
    else setFollowing(false);
  }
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
  const legsOn = (n: RailNetwork) => shown.filter((l) => l.network === n).reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const validDestination = (l: WithdrawalLeg) => l.network === 'stellar-testnet'
    ? /^G[A-Z2-7]{55}$/.test(l.destination) : /^0x[0-9a-fA-F]{40}$/.test(l.destination);
  // The first thing stopping the withdrawal, said in words; null when it can go.
  const blocked: string | null = !shown.length ? t('account.blocked.noLeg')
    : shown.some((l) => !(Number(l.amount) > 0)) ? t('account.blocked.amount')
    : total > Number(acct.balance) + 0.0000005 ? t('account.blocked.balance', { balance: m(acct.balance) })
    : shown.some((l) => legsOn(l.network) > availableOn(l.network) + 0.0000005) ? t('account.blocked.rail')
    : shown.some((l) => !l.destination) ? t('account.blocked.destination')
    : shown.some((l) => !validDestination(l)) ? t('account.blocked.badDestination')
    : null;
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

      {tab === 'in' && <BringIn acct={acct} refresh={refresh} />}

      {tab === 'out' && (
        <div className="space-y-3">
          {following ? (
            <>
              <WithdrawProgress onAllDone={() => setFinished(true)} />
              {finished && (
                <button className="btn-gold text-sm" onClick={() => { setFollowing(false); setFinished(false); setLegs(null); setNote(''); }}>
                  {t('withdrawProgress.newOne')}
                </button>
              )}
            </>
          ) : (<>
          <p className="text-cream-dim text-sm">{t('account.takeOutHint', { max: MAX_LEGS, fee: (acct.withdrawFeeBps / 100).toFixed(1) })}</p>
          {Number(acct.balance) > 0 ? (
            <>
              <p className="text-cream-dim text-xs">{avail?.proposal ? t('rails.proposedSplit') : t('rails.noProposal')}</p>
              {shown.map((l, i) => {
                const rail = railOf(l.network);
                const onChain = legsOn(l.network);
                const tooMuch = onChain > availableOn(l.network) + 0.0000005;
                const later = !tooMuch && onChain > Number(nowOn(l.network)) + 0.0000005;
                return (
                  <div key={i} className="rounded-xl border border-ink-600 p-3 space-y-2">
                    <div className="grid gap-2 sm:grid-cols-[1fr_9rem_auto] items-end">
                      <label className="text-sm sm:col-span-3 sm:max-w-md">
                        <span className="text-cream-dim">{t('rails.railLabel')}</span>
                        {/* Only the chains holding money, each with how much can go out there. */}
                        <select className="field w-full" value={l.network}
                          onChange={(e) => setLeg(i, { network: e.target.value as RailNetwork, destination: '' })}>
                          {fed.map((r) => {
                            const opts = { rail: railLabel(r.network), amount: m(String(availableOn(r.network))), now: m(nowOn(r.network)) };
                            return (
                              <option key={r.network} value={r.network}>
                                {availableOn(r.network) > Number(nowOn(r.network)) ? t('account.chainOptionNow', opts) : t('account.chainOption', opts)}
                              </option>
                            );
                          })}
                        </select>
                      </label>
                      <label className="text-sm">
                        <span className="text-cream-dim">{t(`rails.destinationFor.${railKey(l.network)}`)}</span>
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
                    {tooMuch && (
                      <p className="text-xs text-red-600 dark:text-red-400">
                        {t('account.legTooMuch', { rail: railLabel(l.network), max: m(String(availableOn(l.network))), asked: m(String(onChain)) })}
                      </p>
                    )}
                    {later && (
                      <p className="text-xs text-amber-700 dark:text-amber-300">
                        {t('account.legLater', { rail: railLabel(l.network), now: m(nowOn(l.network)) })}
                      </p>
                    )}
                    {l.destination && !validDestination(l) && (
                      <p className="text-xs text-red-600 dark:text-red-400">{t(`account.badDestination.${railKey(l.network)}`, { chain: railLabel(l.network) })}</p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {l.network === 'stellar-testnet' && rail?.devnet && (
                        <button disabled={!!busy} className="btn text-sm"
                          onClick={() => run(`test-account-${i}`, async () => setLeg(i, { destination: (await api.stellarTestAccount()).account }))}>
                          {busy === `test-account-${i}` ? <Spinner size={13} /> : t('rails.testAccount')}
                        </button>
                      )}
                      {rail?.kind === 'evm' && hasWallet() && (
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
                <button disabled={!!busy || !!blocked} title={blocked ?? undefined} className="btn-gold ml-auto"
                  onClick={() => run('withdraw', async () => { await api.accountWithdraw(shown); setLegs(null); setNote(''); setFinished(false); setFollowing(true); })}>
                  {busy === 'withdraw' ? <Spinner size={13} /> : t('rails.withdraw')}
                </button>
              </div>
              {/* Why it cannot go yet, or what the server answered: right by the button, not at the bottom of the page. */}
              {blocked && <p className="text-sm text-amber-700 dark:text-amber-300 text-right">{blocked}</p>}
              {error && <p className="text-sm text-red-600 dark:text-red-400 text-right">{error}</p>}
              {note && <p className="text-sm text-right">{note}</p>}
              <p className="text-cream-dim text-xs">{t('account.withdrawNote')}</p>
            </>
          ) : <p className="text-sm text-cream-dim">{t('account.nothingToTake')}</p>}
          </>)}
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
                  {e.network && <span className="text-cream-dim"> · {railLabel(e.network)}</span>}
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
      {tab !== 'out' && note && <p className="text-sm">{note}</p>}
      {tab !== 'out' && error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}
