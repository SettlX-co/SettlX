import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import { Spinner } from './components/Loading';

/**
 * Look up an escrow record exactly as SecureX holds it.
 *
 * For a deal's parties while it is live; for anyone once it is purged, when
 * all that is left is a state and zeros -- which is the point of showing it.
 */
export function EscrowLookup() {
  const { t } = useTranslation();
  const [id, setId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [rec, setRec] = useState<Awaited<ReturnType<typeof api.securexEscrow>> | null>(null);

  const look = async () => {
    setBusy(true);
    setError('');
    setRec(null);
    try { setRec(await api.securexEscrow(id.trim())); }
    catch (e: any) { setError(e?.body?.error ?? e?.message ?? String(e)); }
    finally { setBusy(false); }
  };

  const row = (label: string, value: string) => (
    <div className="flex justify-between gap-4 py-1 border-b border-ink-600/50">
      <span className="text-cream-dim">{label}</span>
      <span className="font-mono text-xs text-cream break-all text-right">{value}</span>
    </div>
  );

  return (
    <section className="panel p-4 space-y-3">
      <h2 className="text-cream font-medium">{t('escrowLookup.title')}</h2>
      <p className="text-cream-dim text-xs">{t('escrowLookup.hint')}</p>
      <div className="flex gap-2">
        <input className="field flex-1 font-mono text-xs" placeholder="0x…" value={id} onChange={(e) => setId(e.target.value)} />
        <button className="btn-gold" disabled={busy || !id.trim()} onClick={look}>
          {busy ? <Spinner size={13} /> : t('escrowLookup.look')}
        </button>
      </div>
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      {rec && (
        <div className="text-sm">
          {rec.purged && <p className="text-emerald-700 dark:text-emerald-300 mb-2">{t('escrowLookup.purged')}</p>}
          {row(t('escrowLookup.state'), rec.state)}
          {row(t('escrowLookup.buyer'), rec.buyer)}
          {row(t('escrowLookup.seller'), rec.seller)}
          {row(t('escrowLookup.platform'), rec.platform)}
          {row(t('escrowLookup.total'), rec.total)}
          {row(t('escrowLookup.released'), rec.released)}
          {row(t('escrowLookup.fund'), rec.guarantyFund)}
          {row(t('escrowLookup.fee'), rec.fee)}
        </div>
      )}
    </section>
  );
}
