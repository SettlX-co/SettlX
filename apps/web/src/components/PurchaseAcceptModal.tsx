import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { B2bPurchaseView, Deal, MyProfile } from '../api';
import { b2bRefusal } from '../mode-refusal';
import { railLabel } from '../rail-names';
import { VerifiedAccountPicker } from './RailDetails';
import { Modal } from './Modal';
import { Spinner } from './Loading';

/**
 * The supplier accepts a purchase (spec §2): nothing to sign, only where they are paid. A fiat purchase pays a
 * verified account in its currency; a secure supplier their SecureX account; a public one a wallet, on the sale's
 * own chain when the sale is public crypto, else on a chain of their choice.
 */
export function PurchaseAcceptModal({ deal, onClose, onDone, onProfile }: {
  deal: Deal; onClose: () => void; onDone: () => unknown; onProfile?: () => void;
}) {
  const { t } = useTranslation();
  const view = deal.b2b?.side === 'PURCHASE' ? (deal.b2b as B2bPurchaseView) : null;
  const fixedChain = view?.requiredChain ?? null;
  const [profile, setProfile] = useState<MyProfile | null>(null);
  const [accountId, setAccountId] = useState('');
  const [wallet, setWallet] = useState('');
  const [chain, setChain] = useState(fixedChain ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    api.myProfile().then((p) => { setProfile(p); if (!fixedChain) setChain(p.availableChains[0] ?? ''); }).catch((e) => setErr(e.message));
  }, [fixedChain]);

  const fiat = deal.rail === 'FIAT';
  const secure = profile?.mode === 'SECURE';
  const ready = !!profile && (fiat ? !!accountId : secure || (!!chain && !!wallet.trim()));

  const submit = async () => {
    setBusy(true); setErr('');
    try {
      await api.acceptPurchase(deal.id, fiat ? { sellerBankAccountId: accountId } : secure ? {} : { sellerPayoutWallet: wallet.trim(), chain });
      await onDone();
      onClose();
    } catch (e: any) { setErr(b2bRefusal(e, t) ?? e.message); }
    finally { setBusy(false); }
  };

  return (
    <Modal onClose={onClose}>
      <div className="space-y-4">
        <h3 className="text-lg">{t('b2b.accept.title')}</h3>
        {!profile && !err && <Spinner size={16} />}
        {profile && fiat && (
          <VerifiedAccountPicker accounts={profile.bankAccounts} currency={deal.currency ?? ''} value={accountId}
            onChange={setAccountId} onProfile={onProfile} title={t('b2b.accept.account', { currency: deal.currency ?? '' })} />
        )}
        {profile && !fiat && secure && <p className="text-cream-dim text-sm">{t('b2b.accept.secure')}</p>}
        {profile && !fiat && !secure && (
          <>
            <label className="block">
              <span className="label block mb-1.5">{t('b2b.accept.chain')}</span>
              <select className="field w-full" value={chain} disabled={!!fixedChain} onChange={(e) => setChain(e.target.value)}>
                {(fixedChain ? [fixedChain] : profile.availableChains).map((c) => <option key={c} value={c}>{railLabel(c)}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('b2b.accept.wallet')}</span>
              <input className="field w-full font-mono" value={wallet} onChange={(e) => setWallet(e.target.value)} />
            </label>
          </>
        )}
        {err && <p className="text-red-600 dark:text-red-400 text-sm" role="alert">{err}</p>}
        <div className="flex justify-end gap-3">
          <button className="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button className="btn-gold" disabled={!ready || busy} onClick={submit}>{busy ? <Spinner size={13} /> : t('b2b.accept.confirm')}</button>
        </div>
      </div>
    </Modal>
  );
}
