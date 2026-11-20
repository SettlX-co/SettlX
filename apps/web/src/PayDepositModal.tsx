import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import QRCode from 'qrcode';
import { Building2, Copy, Wallet as WalletIcon } from 'lucide-react';
import { Modal } from './components/Modal';
import { Spinner } from './components/Loading';
import type { RailDeposit } from './api';
import { evmChain } from '@settlx/shared';
import { chooseWallet, chosenWalletName, depositFromWallet, listWallets, walletAddress, wrongChainText, type WalletChoice } from './evm-wallet';
import { api } from './api';
import { fmtMoney } from './format';
import { railLabel } from './rail-names';

/**
 * Paying an Ethereum deposit, two ways, in one window:
 *
 *  - with a wallet app in this browser (MetaMask, Core, Phantom...): picked
 *    here, then it asks to approve and deposit into the deposit contract;
 *  - from anywhere else -- an exchange, a hardware or mobile wallet: a plain
 *    transfer to this deposit's own address, which the platform watches and
 *    forwards into the deposit contract once it is confirmed. Nothing to
 *    connect.
 */
export function PayDepositModal({ deposit, devnet, testToken, initial, only, onClose, onSent }: {
  deposit: RailDeposit; devnet: boolean;
  /** The rail's token is SettlX's own (RailInfo.testToken): only then are test tokens handed out. */
  testToken: boolean;
  initial: 'wallet' | 'exchange';
  /** Just the wallet apps: no tabs (Bring in shows the exchange way itself). */
  only?: 'wallet';
  onClose: () => void;
  /** The payment left (or a test one was made): start the tracker's clock. */
  onSent: (note?: string) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState(initial);
  const [wallets, setWallets] = useState<WalletChoice[] | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [qr, setQr] = useState('');
  const amount = fmtMoney(deposit.amount, 6);
  // The test-token helpers need both a devnet and a token the platform can mint.
  const testTokens = devnet && testToken;
  const confirmations = deposit.confirmations ?? evmChain(deposit.network)?.confirmations ?? 1;

  useEffect(() => { void listWallets().then(setWallets).catch(() => setWallets([])); }, []);
  useEffect(() => {
    if (!deposit.receiveAddress) return;
    QRCode.toDataURL(deposit.receiveAddress, { margin: 1, width: 168, color: { dark: '#1a1a1a', light: '#ffffff' } })
      .then(setQr).catch(() => {});
  }, [deposit.receiveAddress]);

  const run = async (label: string, fn: () => Promise<string | void>) => {
    setBusy(label); setError('');
    try { const note = await fn(); onSent(note ?? undefined); onClose(); }
    catch (e: any) { setError(wrongChainText(e, t) ?? e?.shortMessage ?? e?.body?.error ?? e?.message ?? String(e)); }
    finally { setBusy(''); }
  };

  const tabBtn = (k: 'wallet' | 'exchange', icon: React.ReactNode, label: string) => (
    <button className={`flex-1 inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-sm ${tab === k ? 'bg-gold/15 text-gold' : 'text-cream-dim hover:text-cream'}`}
      onClick={() => setTab(k)}>{icon}{label}</button>
  );

  // The server omits the token's units when it could not read its decimals: never guess an amount to send.
  const unread = deposit.tokenUnits == null || deposit.tokenDecimals == null;
  return (
    <Modal onClose={onClose} maxWidth="max-w-lg">
      <div className="space-y-4">
        <div>
          <h3 className="text-lg text-cream">{only ? t('payModal.chooseTitle') : t('payModal.title', { amount, chain: railLabel(deposit.network) })}</h3>
          <p className="text-cream-dim text-sm">{only ? t('payModal.chooseSubtitle', { amount }) : t('payModal.subtitle')}</p>
        </div>
        {!only && (
          <div className="flex gap-1 p-1 rounded-xl border border-ink-600">
            {tabBtn('wallet', <WalletIcon size={15} />, t('payModal.tabWallet'))}
            {tabBtn('exchange', <Building2 size={15} />, t('payModal.tabExchange'))}
          </div>
        )}

        {tab === 'wallet' && (
          <div className="space-y-3">
            <p className="text-cream-dim text-sm">{t('payModal.walletHint')}</p>
            {unread && <p className="text-sm text-amber-700 dark:text-amber-300">{t('payModal.tokenUnread')}</p>}
            {wallets === null ? <Spinner size={16} /> : wallets.length === 0 ? (
              <p className="text-sm">{t('payModal.noWallet')}</p>
            ) : (
              <ul className="space-y-2">
                {wallets.map((w) => {
                  const last = chosenWalletName() === w.name;
                  return (
                    <li key={w.rdns}>
                      <button disabled={!!busy || unread}
                        className={`w-full flex items-center gap-3 rounded-xl border px-4 py-3 text-left transition-colors ${last ? 'border-gold/60 bg-gold/[0.06]' : 'border-ink-600 hover:border-gold/40'}`}
                        onClick={() => run(`pay-${w.rdns}`, async () => {
                          chooseWallet(w.rdns);
                          const tx = await depositFromWallet({
                            chainId: deposit.chainId!, token: deposit.token!, escrow: deposit.escrow!, reference: deposit.address,
                            // In the token's own units: 18 decimals on some chains, where amountUnits counts 6.
                            amountUnits: deposit.tokenUnits!, decimals: deposit.tokenDecimals!,
                            chainName: railLabel(deposit.network),
                          });
                          return t('rails.walletDeposited', { tx });
                        })}>
                        {w.icon ? <img src={w.icon} alt="" className="w-7 h-7 rounded" /> : <WalletIcon size={22} className="text-gold" />}
                        <span className="flex-1">
                          <span className="block text-cream">{w.name}</span>
                          {last && <span className="block text-xs text-gold">{t('account.lastUsed')}</span>}
                        </span>
                        {busy === `pay-${w.rdns}` ? <Spinner size={14} /> : <span className="text-cream-dim text-sm">{t('payModal.pay')}</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {testTokens && !!wallets?.length && (
              <div className="border-t border-ink-600 pt-3 space-y-2">
                <p className="text-cream-dim text-xs">{t('payModal.testUsdcHint')}</p>
                <div className="flex flex-wrap gap-2">
                  {wallets.map((w) => (
                    <button key={w.rdns} disabled={!!busy} className="btn text-xs"
                      onClick={async () => {
                        setBusy(`usdc-${w.rdns}`); setError('');
                        try { chooseWallet(w.rdns); await api.testToken(deposit.network, await walletAddress(deposit.chainId!)); }
                        catch (e: any) { setError(wrongChainText(e, t) ?? e?.body?.error ?? e?.message ?? String(e)); }
                        finally { setBusy(''); }
                      }}>
                      {busy === `usdc-${w.rdns}` ? <Spinner size={11} /> : t('payModal.testUsdcInto', { name: w.name })}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {tab === 'exchange' && (
          deposit.receiveAddress ? (
            <div className="space-y-3">
              <p className="text-cream-dim text-sm">{t('payModal.exchangeHint')}</p>
              <div className="flex flex-wrap items-center gap-4">
                {qr && <img src={qr} alt="" className="w-[168px] h-[168px] rounded-lg bg-white p-1" />}
                <div className="flex-1 min-w-[12rem] space-y-2 text-sm">
                  <p>{t('payModal.sendExactly', { amount })}</p>
                  <p className="font-mono text-xs break-all text-cream bg-ink-800/60 rounded-lg p-2">{deposit.receiveAddress}</p>
                  <button className="btn text-xs inline-flex items-center gap-1.5" onClick={() => void navigator.clipboard?.writeText(deposit.receiveAddress!)}>
                    <Copy size={12} />{t('payModal.copyAddress')}
                  </button>
                </div>
              </div>
              <ul className="text-xs text-cream-dim list-disc pl-5 space-y-1">
                <li>{t('payModal.networkWarning', { chain: railLabel(deposit.network) })}</li>
                <li>{t('payModal.tokenIs')} <span className="font-mono break-all">{deposit.token}</span></li>
                <li>{t('payModal.detected', { n: confirmations })}</li>
              </ul>
              <div className="flex flex-wrap gap-2">
                <button className="btn-gold text-sm" onClick={() => { onSent(t('payModal.watching')); onClose(); }}>{t('payModal.iSent')}</button>
                {testTokens && (
                  <button disabled={!!busy} className="btn text-sm"
                    onClick={() => run('simulate', async () => { await api.accountDevnetTransfer(deposit.id); return t('payModal.simulated'); })}>
                    {busy === 'simulate' ? <Spinner size={13} /> : t('payModal.simulate')}
                  </button>
                )}
              </div>
            </div>
          ) : <p className="text-sm text-cream-dim">{t('payModal.noAddress')}</p>
        )}

        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      </div>
    </Modal>
  );
}
