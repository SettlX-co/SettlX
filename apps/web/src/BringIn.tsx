import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import QRCode from 'qrcode';
import { evmChain } from '@settlx/shared';
import { Building2, Check, Copy, Wallet as WalletIcon } from 'lucide-react';
import { api, type RailDeposit, type RailNetwork, type SecurexAccount } from './api';
import { DepositProgress } from './DepositProgress';
import { PayDepositModal } from './PayDepositModal';
import { Spinner } from './components/Loading';
import { fmtMoney } from './format';
import { railKind, railLabel } from './rail-names';

/**
 * Bringing money into the SecureX account, one screen at a time:
 *
 *   1. amount and chain  ->  2. how to pay  ->  3. following it  ->  4. done
 *
 * Only the step at hand is on screen. Paying an Ethereum deposit offers a
 * wallet app (a pop-up to pick it) or a plain transfer from an exchange or any
 * wallet (its own address, right here). As soon as the payment is sent -- or
 * seen on its chain, whichever comes first -- the instructions fold away and
 * the live tracker takes over; once credited, a short summary and "Bring in
 * more". Past deposits are in History.
 */

const m = (v: string) => fmtMoney(v, 6);
const SENT_KEY = 'settlx.account.depositSentAt';
const DISMISSED_KEY = 'settlx.account.depositDismissed';
const load = <T,>(k: string, d: T): T => { try { return JSON.parse(sessionStorage.getItem(k) ?? '') as T; } catch { return d; } };
const save = (k: string, v: unknown) => { try { sessionStorage.setItem(k, JSON.stringify(v)); } catch { /* fine without */ } };

export function BringIn({ acct, refresh }: { acct: SecurexAccount; refresh: () => Promise<void> | void }) {
  const { t } = useTranslation();
  const [amount, setAmount] = useState('');
  // The first EVM chain (Ethereum Sepolia first) unless none is offered.
  const [chain, setChain] = useState<RailNetwork | null>(
    (acct.rails.find((r) => r.kind === 'evm') ?? acct.rails[0])?.network ?? null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [sentAt, setSentAt] = useState<Record<string, number>>(() => load(SENT_KEY, {}));
  const [dismissed, setDismissed] = useState<string[]>(() => load(DISMISSED_KEY, []));
  const [seen, setSeen] = useState<Record<string, boolean>>({});
  const [doneId, setDoneId] = useState<string | null>(null);
  const [way, setWay] = useState<'exchange' | null>(null);
  const [walletPopup, setWalletPopup] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [qr, setQr] = useState('');

  // The deposit in hand: the latest one not credited and not set aside.
  const active: RailDeposit | undefined = acct.deposits.find((d) => d.status !== 'CREDITED' && !dismissed.includes(d.id));
  const done = doneId ? acct.deposits.find((d) => d.id === doneId) : undefined;
  const rail = active ? acct.rails.find((r) => r.network === active.network) : undefined;

  const markSent = (id: string) => setSentAt((s) => { const n = { ...s, [id]: s[id] ?? Date.now() }; save(SENT_KEY, n); return n; });
  const setAside = (id: string) => setDismissed((d) => { const n = [...d, id]; save(DISMISSED_KEY, n); return n; });

  // While waiting for a payment, look for it on its chain: a transfer made
  // from an exchange shows up without anyone clicking "I have sent it".
  useEffect(() => {
    if (!active || sentAt[active.id] || seen[active.id]) return;
    let stop = false;
    const look = async () => {
      try { const p = await api.depositProgress(active.id); if (!stop && p.paid) setSeen((s) => ({ ...s, [active.id]: true })); } catch { /* next time */ }
    };
    void look();
    const h = setInterval(look, 5000);
    return () => { stop = true; clearInterval(h); };
  }, [active?.id, sentAt, seen]);

  useEffect(() => {
    setQr('');
    if (!active?.receiveAddress) return;
    QRCode.toDataURL(active.receiveAddress, { margin: 1, width: 160, color: { dark: '#1a1a1a', light: '#ffffff' } }).then(setQr).catch(() => {});
  }, [active?.receiveAddress]);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label); setError('');
    try { await fn(); await refresh(); }
    catch (e: any) { setError(e?.shortMessage ?? e?.body?.error ?? e?.message ?? String(e)); }
    finally { setBusy(''); }
  };

  const steps = [t('bringIn.step1'), t('bringIn.step2'), t('bringIn.step3')];
  const stepper = (at: number) => (
    <ol className="flex items-center gap-2 text-xs">
      {steps.map((s, i) => (
        <li key={s} className="flex items-center gap-2">
          <span className={`w-5 h-5 rounded-full flex items-center justify-center ${i < at ? 'bg-gold text-ink-900' : i === at ? 'border-2 border-gold text-gold' : 'border border-ink-600 text-cream-dim/60'}`}>
            {i < at ? <Check size={11} strokeWidth={3} /> : i + 1}
          </span>
          <span className={i === at ? 'text-cream' : 'text-cream-dim'}>{s}</span>
          {i < steps.length - 1 && <span className="w-6 h-px bg-ink-600" />}
        </li>
      ))}
    </ol>
  );

  // ---- 4. done ---------------------------------------------------------------
  if (done) {
    return (
      <div className="space-y-3">
        {stepper(3)}
        <DepositProgress key={`done-${done.id}`} depositId={done.id} network={done.network} sentAt={sentAt[done.id]} />
        <button className="btn-gold text-sm" onClick={() => { setDoneId(null); setWay(null); setAmount(''); }}>{t('bringIn.more')}</button>
      </div>
    );
  }

  // ---- 3. following it --------------------------------------------------------
  if (active && (sentAt[active.id] || seen[active.id])) {
    return (
      <div className="space-y-3">
        {stepper(2)}
        <DepositProgress depositId={active.id} network={active.network} sentAt={sentAt[active.id]}
          onCredited={() => { setDoneId(active.id); void refresh(); }} />
        <button className="text-xs text-gold hover:text-gold-soft" onClick={() => setShowDetails((v) => !v)}>
          {showDetails ? t('bringIn.hideDetails') : t('bringIn.showDetails')}
        </button>
        {showDetails && (
          <div className="text-xs text-cream-dim space-y-1 break-all">
            <p>{t('bringIn.sendWhat', { amount: m(active.amount), chain: railLabel(active.network) })}</p>
            {(rail?.kind ?? railKind(active.network)) === 'stellar' ? <p className="font-mono">{active.address}</p> : (
              <>
                {active.receiveAddress && <p>{t('bringIn.receiveAddress')} <span className="font-mono">{active.receiveAddress}</span></p>}
                <p>{t('rails.reference')} <span className="font-mono">{active.address}</span></p>
              </>
            )}
          </div>
        )}
      </div>
    );
  }

  // ---- 2. how to pay ----------------------------------------------------------
  if (active) {
    const isEth = (rail?.kind ?? railKind(active.network)) === 'evm';
    return (
      <div className="space-y-4">
        {stepper(1)}
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-cream">{t('bringIn.sendWhat', { amount: m(active.amount), chain: railLabel(active.network) })}</p>
          <button className="text-xs text-cream-dim hover:text-cream" onClick={() => { setAside(active.id); setWay(null); }}>{t('bringIn.cancel')}</button>
        </div>
        <p className="text-cream-dim text-xs">{t('account.feeNote', { fee: m(active.fee), net: m(active.net), asset: 'USDC' })}</p>

        {isEth ? (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <button className="rounded-xl border border-ink-600 hover:border-gold/50 p-4 text-left space-y-1 transition-colors"
                onClick={() => setWalletPopup(true)}>
                <span className="flex items-center gap-2 text-cream"><WalletIcon size={16} className="text-gold" />{t('payModal.tabWallet')}</span>
                <span className="block text-cream-dim text-xs">{t('bringIn.walletWay')}</span>
              </button>
              <button className={`rounded-xl border p-4 text-left space-y-1 transition-colors ${way === 'exchange' ? 'border-gold/60 bg-gold/[0.05]' : 'border-ink-600 hover:border-gold/50'}`}
                onClick={() => setWay('exchange')}>
                <span className="flex items-center gap-2 text-cream"><Building2 size={16} className="text-gold" />{t('payModal.tabExchange')}</span>
                <span className="block text-cream-dim text-xs">{t('bringIn.exchangeWay')}</span>
              </button>
            </div>
            {way === 'exchange' && active.receiveAddress && (
              <div className="rounded-xl border border-gold/30 p-4 space-y-3">
                <div className="flex flex-wrap items-center gap-4">
                  {qr && <img src={qr} alt="" className="w-[160px] h-[160px] rounded-lg bg-white p-1" />}
                  <div className="flex-1 min-w-[12rem] space-y-2 text-sm">
                    <p>{t('payModal.sendExactly', { amount: m(active.amount) })}</p>
                    <p className="font-mono text-xs break-all text-cream bg-ink-800/60 rounded-lg p-2">{active.receiveAddress}</p>
                    <button className="btn text-xs inline-flex items-center gap-1.5" onClick={() => void navigator.clipboard?.writeText(active.receiveAddress!)}>
                      <Copy size={12} />{t('payModal.copyAddress')}
                    </button>
                  </div>
                </div>
                <ul className="text-xs text-cream-dim list-disc pl-5 space-y-1">
                  <li>{t('payModal.networkWarning', { chain: railLabel(active.network) })}</li>
                  <li>{t('payModal.detected', { n: active.confirmations ?? evmChain(active.network)?.confirmations ?? 1 })}</li>
                </ul>
                <div className="flex flex-wrap gap-2">
                  <button className="btn-gold text-sm" onClick={() => markSent(active.id)}>{t('payModal.iSent')}</button>
                  {acct.devnet && rail?.testToken && (
                    <button disabled={!!busy} className="btn text-sm"
                      onClick={() => run('simulate', async () => { await api.accountDevnetTransfer(active.id); markSent(active.id); })}>
                      {busy === 'simulate' ? <Spinner size={13} /> : t('payModal.simulate')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="rounded-xl border border-gold/30 p-4 space-y-2 text-sm">
            <p>{t('rails.sendExactly', { amount: m(active.amount), asset: rail?.asset.code ?? 'USDC' })}</p>
            <p className="text-cream-dim">{t('rails.toAccount')}</p>
            <p className="font-mono text-xs break-all text-cream bg-ink-800/60 rounded-lg p-2">{active.address}</p>
            <p className="text-cream-dim text-xs">{t('rails.assetIssuer', { asset: rail?.asset.code ?? 'USDC' })} <span className="font-mono break-all">{rail?.asset.issuer}</span></p>
            <div className="flex flex-wrap gap-2 pt-1">
              <button className="btn text-xs inline-flex items-center gap-1.5" onClick={() => void navigator.clipboard?.writeText(active.address)}><Copy size={12} />{t('payModal.copyAddress')}</button>
              <button className="btn-gold text-sm" onClick={() => markSent(active.id)}>{t('payModal.iSent')}</button>
              {rail?.devnet && (
                <button disabled={!!busy} className="btn text-sm"
                  onClick={() => { markSent(active.id); void run('devnet', () => api.accountDevnetPay(active.id)); }}>
                  {busy === 'devnet' ? <Spinner size={13} /> : t('rails.devnetPay')}
                </button>
              )}
            </div>
          </div>
        )}
        {isEth && acct.devnet && rail?.testToken && way !== 'exchange' && (
          <button disabled={!!busy} className="text-xs text-cream-dim hover:text-cream"
            onClick={() => { markSent(active.id); void run('devnet', () => api.accountDevnetPay(active.id)); }}>
            {t('rails.devnetPay')}
          </button>
        )}
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        {walletPopup && (
          <PayDepositModal deposit={active} devnet={acct.devnet} testToken={!!rail?.testToken} initial="wallet" only="wallet"
            onClose={() => setWalletPopup(false)} onSent={() => markSent(active.id)} />
        )}
      </div>
    );
  }

  // ---- 1. amount and chain ----------------------------------------------------
  return (
    <div className="space-y-4">
      {stepper(0)}
      <label className="block text-sm max-w-xs">
        <span className="text-cream-dim">{t('account.amountToSend', { asset: 'USDC' })}</span>
        <input className="field w-full text-lg" value={amount} inputMode="decimal" placeholder="10000" autoFocus
          onChange={(e) => setAmount(e.target.value.trim())} />
      </label>
      <label className="block text-sm max-w-xs">
        <span className="text-cream-dim">{t('bringIn.fromWhich')}</span>
        <select className="field w-full" value={chain ?? ''} onChange={(e) => setChain(e.target.value as RailNetwork)}>
          {acct.rails.map((r) => <option key={r.network} value={r.network}>{r.label}</option>)}
        </select>
      </label>
      <p className="text-cream-dim text-xs">{t('account.bringInHint', { fee: (acct.depositFeeBps / 100).toFixed(1) })}</p>
      <div className="flex flex-wrap items-center gap-3">
        <button disabled={!!busy || !chain || !(Number(amount) > 0)} className="btn-gold"
          onClick={() => run('open', async () => { await api.openAccountDeposit(chain!, amount); setWay(null); })}>
          {busy === 'open' ? <Spinner size={13} /> : t('bringIn.continue')}
        </button>
        {acct.devnet && (
          <button disabled={!!busy} className="text-xs text-cream-dim hover:text-cream"
            onClick={() => run('topup', () => api.accountDevnetTopup())}>
            {busy === 'topup' ? <Spinner size={11} /> : t('account.devnetTopup')}
          </button>
        )}
      </div>
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}
