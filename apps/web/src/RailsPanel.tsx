import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownToLine, ArrowUpFromLine, Copy } from 'lucide-react';
import { api, isSecurexAccount } from './api';
import type { AccountEntry, Deal, DealFunding, DealWithdrawals, RailNetwork } from './api';
import { ensureReturnPermit, securexRefusal, signErase } from './securex-sign';
import { Spinner } from './components/Loading';
import { fmtMoney } from './format';
import { modeRefusal } from './mode-refusal';

/** Money as the app shows it, keeping every decimal an amount to send has. */
const m = (v: string) => fmtMoney(v, 6);

export const TX_LINK: Record<RailNetwork, (tx: string) => string> = {
  'stellar-testnet': (tx) => `https://stellar.expert/explorer/testnet/tx/${tx}`,
  'ethereum-sepolia': (tx) => `https://sepolia.etherscan.io/tx/${tx}`,
};

export function CopyText({ value }: { value: string }) {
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

/**
 * A SecureX deal's money, as the company's account sees it.
 *
 * The deal is funded from the buyer's SecureX account when the buyer approves
 * finalisation: the platform moves the price and the guaranty fund from its
 * hot wallet to the deal, and the account is debited. What the deal pays out
 * (each tranche to the seller, a refund, the unused fund to the buyer) comes
 * back to that party's account by itself. Money only enters and leaves
 * SecureX from the Wallet, never on a deal.
 */
export function RailsPanel({ deal, me }: { deal: Deal; me: 'BUYER' | 'SELLER' }) {
  const { t } = useTranslation();
  const [funding, setFunding] = useState<DealFunding | null>(null);
  const [balance, setBalance] = useState<string | null>(null);
  const [moves, setMoves] = useState<AccountEntry[]>([]);
  const [returnNeeded, setReturnNeeded] = useState(false);
  const [mine, setMine] = useState<DealWithdrawals | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');

  const refresh = useCallback(async () => {
    try { setFunding(await api.securexDeposits(deal.id)); } catch { /* shown as absent */ }
    try {
      const a = await api.account();
      // A public customer's answer is { mode: 'PUBLIC', balances: [] }: no
      // balance and no entries, so there is nothing to show.
      if (isSecurexAccount(a)) {
        setBalance(a.balance);
        setMoves(a.entries.filter((e) => e.deal?.id === deal.id));
      } else {
        setBalance(null);
        setMoves([]);
      }
    } catch { setBalance(null); }
    try { setReturnNeeded((await api.returnPermit(deal.id)).needed); } catch { /* key not registered yet: nothing paid to it either */ }
    try { setMine(await api.securexWithdrawals(deal.id)); } catch { /* no key on this deal yet */ }
  }, [deal.id]);

  useEffect(() => {
    void refresh();
    const h = setInterval(() => { void refresh(); }, 10_000);
    return () => clearInterval(h);
  }, [refresh]);

  const run = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(label); setError(''); setNote('');
    try { await fn(); await refresh(); }
    catch (e: any) { setError(modeRefusal(e, t, 'accept')?.text ?? securexRefusal(e) ?? e?.body?.error ?? e?.message ?? String(e)); }
    finally { setBusy(''); }
  };

  if (!funding) return null;
  const beforeFunding = ['DRAFT', 'PROPOSED', 'ACCEPTED'].includes(String(deal.state));
  const needed = Number(funding.shortfall);
  const short = balance !== null && needed > Number(balance);
  const closed = ['COMPLETED', 'RELEASED', 'REFUNDED'].includes(String(deal.state));

  return (
    <section className="panel p-6 lc-noprint">
      <h3 className="text-lg mb-1">{t('rails.heading')}</h3>
      <p className="text-cream-dim text-sm">{t('account.dealSubtitle')}</p>
      <div className="hr-gold !mx-0 !my-4" />

      {me === 'BUYER' && beforeFunding && (
        <div className="space-y-2">
          <h4 className="font-medium flex items-center gap-1.5"><ArrowDownToLine size={15} className="text-gold" />{t('rails.fundHeading')}</h4>
          {needed > 0 ? (
            <>
              <p className="text-sm">{t('account.dealNeeds', { needed: m(funding.shortfall), balance: m(balance ?? '0'), asset: 'USDC' })}</p>
              <p className={`text-sm ${short ? 'text-red-600 dark:text-red-400' : 'text-cream-dim'}`}>
                {short ? t('account.dealShort', { missing: m(String(needed - Number(balance ?? 0))), asset: 'USDC' }) : t('account.dealCovered')}
              </p>
            </>
          ) : <p className="text-sm">{t('rails.readyToFinalise')}</p>}
        </div>
      )}

      <div className={me === 'BUYER' && beforeFunding ? 'mt-6 space-y-2' : 'space-y-2'}>
        <h4 className="font-medium flex items-center gap-1.5"><ArrowUpFromLine size={15} className="text-gold" />{t('account.returnsHeading')}</h4>
        <p className="text-cream-dim text-sm">{t('account.returnsHint')}</p>
        {returnNeeded && (
          <div className="rounded-xl border border-ink-600 p-3 text-sm space-y-2">
            <p>{t('account.returnPermitNeeded')}</p>
            <button disabled={!!busy} className="btn-gold text-sm"
              onClick={() => run('return-permit', async () => { await ensureReturnPermit(deal.id); setNote(t('account.returnPermitDone')); })}>
              {busy === 'return-permit' ? <Spinner size={13} /> : t('account.returnPermitSign')}
            </button>
          </div>
        )}
        {moves.length > 0 && (
          <ul className="text-sm space-y-1">
            {moves.map((e) => (
              <li key={e.id} className="flex flex-wrap gap-x-3">
                <span className="text-cream-dim text-xs w-36">{new Date(e.at).toLocaleString()}</span>
                <span className="flex-1">{t(`account.kind.${e.kind}`)}</span>
                <span>{Number(e.amount) > 0 ? '+' : ''}{m(e.amount)} USDC</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {funding.eraseEnabled && closed && mine && Number(mine.balance) === 0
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

      {note && <p className="mt-4 text-sm">{note}</p>}
      {error && <p className="mt-4 text-sm text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}
