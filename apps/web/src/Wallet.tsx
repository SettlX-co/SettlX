import { AccountPanel } from './AccountPanel';
import { useEffect, useState } from 'react';
import { api } from './api';
import type { Currency, BankTransferRequest } from './api';
import { fmtMoney } from './format';
import { useUser } from './user';
import { useTranslation } from 'react-i18next';
import {
  CheckCircle2, Clock, Coins, Send, RefreshCw, ShieldPlus,
  Landmark, QrCode, Copy, SlidersHorizontal,
} from 'lucide-react';
import { StatusPill, bankTransferStatusTone, bankTransferStatusLabel } from './components/StatusPill';
import { Tabs } from './components/Tabs';
import { Spinner } from './components/Loading';
import { useToast } from './toast';
import { PageHeader } from './components/PageHeader';
import { SelectModal } from './components/SelectModal';
import { Skeleton } from './components/Loading';
import QRCode from 'qrcode';
import { isEd25519PublicKey } from '@settlx/shared';

type Deposit = { txHash: string; amount: string; asset: string; from: string; at: string };
type InfoTab = 'overview' | 'deposits' | 'transfers' | 'destinations';
type OpTab = 'crypto' | 'bank' | 'withdraw';
const CURRENCY_OPTIONS = [{ value: 'USDC', label: 'USDC' }, { value: 'EURC', label: 'EURC' }];

export function Wallet() {
  const { userId, wallet } = useUser();
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [bal, setBal] = useState<Array<{ code: string; balance: string }>>([]);
  const [dests, setDests] = useState<Array<{ address: string; label?: string; verified: boolean }>>([]);
  const [newDest, setNewDest] = useState({ address: '', label: '' });
  const [wd, setWd] = useState({ destination: '', currency: 'USDC' as Currency, amount: '10.0000000' });

  const [infoTab, setInfoTab] = useState<InfoTab>('overview');
  const [opTab, setOpTab] = useState<OpTab>('crypto');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [deposits, setDeposits] = useState<Deposit[]>([]);
  const [depositsLoading, setDepositsLoading] = useState(true);
  const [bankForm, setBankForm] = useState({ amount: '1000.00', currency: 'USDC' as Currency, note: '' });
  const [bankBusy, setBankBusy] = useState(false);
  const [bankErr, setBankErr] = useState('');
  const [lastRequest, setLastRequest] = useState<(BankTransferRequest & { bankDetails: import('./api').BankDetails }) | null>(null);
  const [myTransfers, setMyTransfers] = useState<BankTransferRequest[]>([]);
  // Demo top-up. Hidden entirely once the server says no — on mainnet the
  // endpoint refuses, so showing a button would only ever produce an error.
  const [mintBusy, setMintBusy] = useState('');
  const [mintUnavailable, setMintUnavailable] = useState(false);

  /**
   * Which chain this wallet is on, decided by the address itself.
   *
   * Not by a build flag or a config call: the address is the thing that is
   * actually true, it is already in hand, and it cannot drift out of step
   * with the deployment the way a flag can. A Stellar account is a `G…`
   * strkey with a version byte and a CRC; anything else here is a SecureX
   * (EVM) address.
   */
  const onStellar = !!wallet && isEd25519PublicKey(wallet);

  const refresh = async () => {
    if (wallet) {
      // The SecureX reader is imported HERE rather than at the top of the
      // file, and that is load-bearing rather than tidy. It pulls in ethers
      // and `@settlx/securex`; a static import puts both in the eager main
      // chunk, which every screen then pays for -- and a failure anywhere in
      // that graph takes the whole app down before it renders, with an empty
      // page and no console error to say why. Behind a dynamic import it is
      // fetched only by a wallet that is actually on SecureX.
      const read = onStellar
        ? api.balance(wallet)
        : import('./securex-chain').then((m) => m.securexBalance(wallet));
      setBal(await read.catch(() => []));
    }
    if (userId) setDests(await api.listDestinations(userId).catch(() => []));
  };

  const topUp = async (currency: Currency) => {
    if (!userId) return;
    setMintBusy(currency);
    try {
      const r = await api.demoMint(userId, '5000', currency);
      toast.success(t('wallet.topUpDone', { amount: fmtMoney(r.minted), currency: r.currency }));
      await refresh();
    } catch (e: any) {
      // A 403 here means the deployment has it switched off rather than
      // anything the user did — stop offering it instead of repeating an error.
      if (/not available/i.test(e?.message ?? '')) setMintUnavailable(true);
      else toast.error(e?.message ?? t('wallet.topUpFailed'));
    } finally {
      setMintBusy('');
    }
  };
  useEffect(() => { refresh(); }, [wallet, userId]);

  useEffect(() => {
    if (!wallet) return;
    QRCode.toDataURL(wallet, { margin: 1, width: 176, color: { dark: '#1a1a1a', light: '#00000000' } })
      .then(setQrDataUrl).catch(() => {});
  }, [wallet]);

  const loadDeposits = async () => {
    if (!wallet) return;
    // Horizon lists payments into a STELLAR account. On SecureX there is no
    // such endpoint to call and no Stellar address to call it about, so this
    // stops rather than sending a request that can only ever be a 400.
    //
    // It leaves the deposits tab empty on SecureX, which is honest — the
    // equivalent there is the mirror token's Transfer log, and reading that
    // is a separate piece of work rather than something to fake here.
    if (!onStellar) { setDeposits([]); setDepositsLoading(false); return; }
    setDepositsLoading(true);
    try {
      const res = await fetch(`https://horizon-testnet.stellar.org/accounts/${wallet}/payments?order=desc&limit=10`);
      const json = await res.json();
      const records = (json?._embedded?.records ?? []) as any[];
      const rows: Deposit[] = records
        .filter((r) => (r.type === 'payment' || r.type === 'path_payment_strict_receive' || r.type === 'path_payment_strict_send') && r.to === wallet && r.asset_type !== 'native')
        .map((r) => ({ txHash: r.transaction_hash, amount: r.amount, asset: r.asset_code, from: r.from, at: r.created_at }));
      setDeposits(rows);
    } catch { setDeposits([]); }
    finally { setDepositsLoading(false); }
  };
  useEffect(() => { loadDeposits(); }, [wallet]);

  const loadMyTransfers = () => api.myBankTransfers().then(setMyTransfers).catch(() => {});
  useEffect(() => { loadMyTransfers(); }, []);

  const copy = (text: string) => { navigator.clipboard.writeText(text); toast.success(t('common.copied')); };

  const submitBankRequest = async () => {
    setBankBusy(true); setBankErr('');
    try {
      const r = await api.requestBankTransfer(bankForm);
      setLastRequest(r);
      await loadMyTransfers();
    } catch (e: any) { setBankErr(e.message); }
    finally { setBankBusy(false); }
  };

  const addDest = async () => {
    try {
      await api.registerDestination(userId, newDest.address, newDest.label);
      setNewDest({ address: '', label: '' });
      toast.success(t('wallet.destinationAdded'));
      await refresh();
    } catch (e: any) { toast.error(e.message); }
  };
  const doWithdraw = async () => {
    try {
      const r = await api.withdraw(userId, wd.destination, wd.currency, wd.amount);
      toast.success(t('wallet.sent', { tx: r.txHash.slice(0, 10) }));
      await refresh();
    } catch (e: any) { toast.error(e.message); }
  };

  return (
    <div className="max-w-2xl mx-auto">
      <PageHeader title={t('wallet.title')} subtitle={t('wallet.pageSubtitle')} />
      <div className="space-y-4">
      {/* On SecureX the company's money is its SecureX account: bring in, take
          out, history. The cards below are the Stellar-era account wallet,
          shown only on Stellar; on SecureX only the bank (cash) tab remains. */}
      {wallet && !onStellar && <AccountPanel />}
      {/* --- account card: identity, balances, history — one card, switchable views --- */}
      {(!wallet || onStellar) && (
      <section className="panel p-6">
        {!wallet ? (
          <div className="space-y-4">
            <div className="flex gap-2">
              {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-8 w-24 rounded-full" />)}
            </div>
            <Skeleton className="h-3 w-64" />
            <div className="flex gap-6">
              <Skeleton className="h-6 w-28" />
              <Skeleton className="h-6 w-28" />
            </div>
          </div>
        ) : (
          <>
            <Tabs
              tabs={[
                { key: 'overview', label: t('wallet.tabOverview') },
                { key: 'deposits', label: t('wallet.tabDeposits') },
                { key: 'transfers', label: t('wallet.tabTransfers'), badge: myTransfers.length || undefined },
                { key: 'destinations', label: t('wallet.tabDestinations'), badge: dests.length || undefined },
              ]}
              active={infoTab}
              onChange={(k) => setInfoTab(k as InfoTab)}
            />

            {infoTab === 'overview' && (
              <div className="mt-3">
                <p className="text-xs font-mono break-all text-cream-dim">{wallet}</p>
                <div className="flex flex-wrap gap-6 mt-3">
                  {bal.map((b) => (
                    <div key={b.code} className="inline-flex items-center gap-2">
                      <Coins size={16} className="text-gold" />
                      <span className="label">{b.code}</span> <span className="text-cream ml-1 text-xl font-bold">{fmtMoney(b.balance)}</span>
                    </div>
                  ))}
                  {bal.length === 0 && <span className="text-cream-dim/60 text-sm">{t('wallet.noBalances')}</span>}
                </div>
                <div className="flex flex-wrap items-center gap-3 mt-3">
                  <button onClick={refresh} className="text-gold hover:text-gold-soft text-xs transition-colors inline-flex items-center gap-1"><RefreshCw size={12} />{t('common.refresh')}</button>
                  {!mintUnavailable && (
                    <>
                      <span className="text-cream-dim/40 text-xs">·</span>
                      <span className="text-cream-dim/60 text-xs">{t('wallet.topUpLabel')}</span>
                      {(['USDC', 'EURC'] as const).map((c) => (
                        <button key={c} disabled={!!mintBusy} onClick={() => topUp(c)}
                          className="btn !py-0.5 !px-2 text-xs">
                          {mintBusy === c ? <Spinner size={11} /> : `+5 000 ${c}`}
                        </button>
                      ))}
                    </>
                  )}
                </div>
              </div>
            )}

            {infoTab === 'deposits' && (
              <div className="mt-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="label inline-flex items-center gap-1.5"><QrCode size={12} />{t('wallet.recentDeposits')}</span>
                  <button onClick={loadDeposits} className="text-gold hover:text-gold-soft text-xs inline-flex items-center gap-1"><RefreshCw size={11} />{t('common.refresh')}</button>
                </div>
                {depositsLoading ? (
                  <div className="space-y-1.5">
                    {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-4 w-full" />)}
                  </div>
                ) : deposits.length === 0 ? (
                  <p className="text-cream-dim/60 text-sm">{t('wallet.noDeposits')}</p>
                ) : (
                  <ul className="text-sm space-y-1.5">
                    {deposits.map((d) => (
                      <li key={d.txHash} className="flex items-center justify-between text-xs">
                        <span className="text-cream">+{fmtMoney(d.amount)} {d.asset}</span>
                        <span className="text-cream-dim/60 font-mono">{d.from.slice(0, 6)}…{d.from.slice(-4)}</span>
                        <a className="text-gold hover:text-gold-soft" target="_blank" rel="noreferrer"
                          href={`https://stellar.expert/explorer/testnet/tx/${d.txHash}`}>{t('dealDetail.tx')}</a>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {infoTab === 'transfers' && (
              <div className="mt-3">
                {myTransfers.length === 0 ? (
                  <p className="text-cream-dim/60 text-sm">{t('wallet.noDeposits')}</p>
                ) : (
                  <ul className="text-sm space-y-1.5">
                    {myTransfers.map((r) => (
                      <li key={r.id} className="flex items-center justify-between text-xs gap-2">
                        <span className="font-mono text-cream-dim">{r.reference}</span>
                        <span className="text-cream">{fmtMoney(r.amount)} {r.currency}</span>
                        <span className="text-cream-dim/60">{new Date(r.createdAt).toLocaleDateString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB')}</span>
                        <StatusPill label={bankTransferStatusLabel(t, r.status)} tone={bankTransferStatusTone(r.status)} />
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {infoTab === 'destinations' && (
              <div className="mt-3">
                <p className="text-cream-dim text-sm mb-3">{t('wallet.allowlistHint')}</p>
                <ul className="text-sm mb-3 space-y-1">
                  {dests.map((d) => (
                    <li key={d.address} className="font-mono text-xs text-cream-dim inline-flex items-center gap-1">
                      {d.address} {d.label && <span className="text-cream-dim/60">({d.label})</span>} {d.verified ? <CheckCircle2 size={13} className="text-emerald-700 dark:text-emerald-300" /> : <Clock size={13} className="text-gold" />}
                    </li>
                  ))}
                  {dests.length === 0 && <li className="text-cream-dim/60">{t('wallet.noDestinations')}</li>}
                </ul>
                <div className="flex flex-wrap gap-2">
                  <input className="field flex-1 min-w-[180px] font-mono" placeholder={t('wallet.addressPlaceholder')} value={newDest.address} onChange={(e) => setNewDest({ ...newDest, address: e.target.value })} />
                  <input className="field w-32" placeholder={t('wallet.labelPlaceholder')} value={newDest.label} onChange={(e) => setNewDest({ ...newDest, label: e.target.value })} />
                  <button onClick={addDest} className="btn whitespace-nowrap inline-flex items-center gap-1.5"><ShieldPlus size={14} />{t('wallet.add')}</button>
                </div>
              </div>
            )}
          </>
        )}
      </section>
      )}

      {/* --- operations card: deposit / bank / withdraw — one card, switchable actions --- */}
      {wallet && (
        <section className="panel p-6">
          <h3 className="text-lg mb-1 inline-flex items-center gap-2"><SlidersHorizontal size={18} className="text-gold" />{t('wallet.operationsTitle')}</h3>
          <p className="text-cream-dim text-sm mb-3">{t('wallet.operationsHint')}</p>
          <Tabs
            tabs={onStellar ? [
              { key: 'crypto', label: t('wallet.tabCrypto') },
              { key: 'bank', label: t('wallet.tabBank') },
              { key: 'withdraw', label: t('wallet.withdraw') },
            ] : [{ key: 'bank', label: t('wallet.tabBank') }]}
            active={onStellar ? opTab : 'bank'}
            onChange={(k) => setOpTab(k as OpTab)}
          />

          {onStellar && opTab === 'crypto' && (
            <div className="space-y-3 mt-3">
              <div className="flex flex-col sm:flex-row gap-4 items-start">
                {qrDataUrl && (
                  <div className="bg-white p-2 rounded-md border border-ink-600 flex-shrink-0">
                    <img src={qrDataUrl} alt="QR" width={176} height={176} />
                  </div>
                )}
                <div className="flex-1 min-w-0 space-y-2">
                  {/*
                    The deposit instruction has to name the right chain, and
                    this is the one place on the screen where being wrong
                    costs money rather than looking untidy: the Stellar copy
                    invited the user to send Stellar USDC to what is, on this
                    deployment, an EVM address. Assets sent to an address on a
                    chain that does not have it are not recoverable.
                  */}
                  <p className="text-cream-dim text-sm">
                    {t(onStellar ? 'wallet.cryptoHint' : 'wallet.cryptoHintSecurex')}
                  </p>
                  <div className="flex items-center gap-2">
                    <input readOnly className="field flex-1 font-mono text-xs" value={wallet} />
                    <button onClick={() => copy(wallet)} className="btn !p-2" title={t('common.copy')} aria-label={t('common.copy')}><Copy size={14} /></button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {(opTab === 'bank' || !onStellar) && (
            <div className="space-y-3 mt-3">
              {!lastRequest ? (
                <div className="flex flex-wrap gap-3 items-end">
                  <label>
                    <span className="label block mb-1.5">{t('wallet.amount')}</span>
                    <input className="field w-32" value={bankForm.amount} onChange={(e) => setBankForm({ ...bankForm, amount: e.target.value })} />
                  </label>
                  <label>
                    <span className="label block mb-1.5">{t('wallet.asset')}</span>
                    <SelectModal value={bankForm.currency} options={CURRENCY_OPTIONS} placeholder={t('wallet.asset')}
                      title={t('wallet.asset')} onChange={(v) => setBankForm({ ...bankForm, currency: v as Currency })} />
                  </label>
                  <label className="flex-1 min-w-[160px]">
                    <span className="label block mb-1.5">{t('wallet.bankNote')}</span>
                    <input className="field w-full" value={bankForm.note} onChange={(e) => setBankForm({ ...bankForm, note: e.target.value })} />
                  </label>
                  <button onClick={submitBankRequest} disabled={bankBusy} className="btn-gold inline-flex items-center gap-1.5">
                    <Landmark size={14} />{t('wallet.bankRequest')}
                  </button>
                </div>
              ) : (
                <div className="rounded-md border border-gold/40 p-4 space-y-3">
                  <p className="text-emerald-700 dark:text-emerald-300 text-sm inline-flex items-center gap-1.5">
                    <CheckCircle2 size={14} />{t('wallet.bankRequestCreated')}
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                    <div><span className="label block mb-0.5">{t('wallet.bankBeneficiary')}</span>{lastRequest.bankDetails.beneficiary}</div>
                    <div><span className="label block mb-0.5">{t('wallet.bankName')}</span>{lastRequest.bankDetails.bankName}</div>
                    <div className="inline-flex items-center gap-2">
                      <div><span className="label block mb-0.5">IBAN</span><span className="font-mono">{lastRequest.bankDetails.iban}</span></div>
                      <button onClick={() => copy(lastRequest.bankDetails.iban)} className="btn !p-1.5 mt-4" title={t('common.copy')} aria-label={t('common.copy')}><Copy size={12} /></button>
                    </div>
                    <div><span className="label block mb-0.5">BIC</span><span className="font-mono">{lastRequest.bankDetails.bic}</span></div>
                    <div className="sm:col-span-2 inline-flex items-center gap-2">
                      <div><span className="label block mb-0.5">{t('wallet.bankReference')}</span><span className="font-mono text-gold">{lastRequest.reference}</span></div>
                      <button onClick={() => copy(lastRequest.reference)} className="btn !p-1.5 mt-4" title={t('common.copy')} aria-label={t('common.copy')}><Copy size={12} /></button>
                    </div>
                  </div>
                  <p className="text-cream-dim/60 text-xs">{t('wallet.bankReferenceHint')}</p>
                  <p className="text-gold/80 text-xs">{t('wallet.bankDemoNotice')}</p>
                  <button onClick={() => setLastRequest(null)} className="text-gold hover:text-gold-soft text-xs">{t('wallet.bankNewRequest')}</button>
                </div>
              )}
              {bankErr && <p className="text-red-600 dark:text-red-400 text-sm">{bankErr}</p>}
            </div>
          )}

          {onStellar && opTab === 'withdraw' && (
            <div className="mt-3">
              {dests.filter((d) => d.verified).length === 0 && (
                <p className="text-cream-dim/60 text-sm mb-3">{t('wallet.noVerifiedDestinationsHint')}</p>
              )}
              <div className="flex flex-wrap gap-3 items-end">
                <label className="flex-1 min-w-[160px]">
                  <span className="label block mb-1.5">{t('wallet.to')}</span>
                  <SelectModal value={wd.destination}
                    options={dests.filter((d) => d.verified).map((d) => ({ value: d.address, label: d.label || d.address, hint: d.label ? d.address : undefined }))}
                    placeholder={t('wallet.selectRegistered')} title={t('wallet.to')}
                    onChange={(destination) => setWd({ ...wd, destination })} />
                </label>
                <label>
                  <span className="label block mb-1.5">{t('wallet.asset')}</span>
                  <SelectModal value={wd.currency} options={CURRENCY_OPTIONS} placeholder={t('wallet.asset')}
                    title={t('wallet.asset')} onChange={(v) => setWd({ ...wd, currency: v as Currency })} />
                </label>
                <label>
                  <span className="label block mb-1.5">{t('wallet.amount')}</span>
                  <input className="field w-28" value={wd.amount} onChange={(e) => setWd({ ...wd, amount: e.target.value })} />
                </label>
                <button onClick={doWithdraw} disabled={!wd.destination} className="btn-gold inline-flex items-center gap-1.5"><Send size={14} />{t('wallet.send')}</button>
              </div>
            </div>
          )}
        </section>
      )}
      </div>
    </div>
  );
}
