import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type ComplianceAccess, type ComplianceRead } from './api';
import { Spinner } from './components/Loading';

/**
 * A deal's compliance record, for SettlX operators only.
 *
 * Kept apart from the deal under its own key, for the legal retention period
 * and then destroyed. Opening it takes a stated reason and the passkey; the
 * server logs the opening before it decrypts anything, and the log shows here.
 */
export function ComplianceRecord({ dealId }: { dealId: string }) {
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [read, setRead] = useState<ComplianceRead | null>(null);
  const [log, setLog] = useState<ComplianceAccess[]>([]);

  const loadLog = () => api.complianceAccess(dealId).then(setLog).catch(() => {});
  useEffect(() => { void loadLog(); }, [dealId]);

  const open = async () => {
    setBusy(true);
    setError('');
    try { setRead(await api.complianceRecord(dealId, reason.trim())); await loadLog(); }
    catch (e: any) { setError(e?.body?.error ?? e?.message ?? String(e)); }
    finally { setBusy(false); }
  };

  const section = (title: string, value: unknown) => (
    <div>
      <h3 className="text-cream text-sm font-medium mb-1">{title}</h3>
      <pre className="text-[11px] font-mono text-cream-dim bg-ink-800/60 rounded p-3 overflow-x-auto whitespace-pre-wrap break-all">
        {JSON.stringify(value, null, 2)}
      </pre>
    </div>
  );

  return (
    <section className="panel p-6 space-y-4">
      <div>
        <h2 className="text-cream font-medium">{t('compliance.title')}</h2>
        <p className="text-cream-dim text-xs mt-1">{t('compliance.hint')}</p>
      </div>
      {!read && (
        <div className="space-y-2">
          <input className="field w-full" placeholder={t('compliance.reasonPlaceholder')} value={reason} onChange={(e) => setReason(e.target.value)} />
          <button className="btn-gold" disabled={busy || reason.trim().length < 10} onClick={open}>
            {busy ? <Spinner size={13} /> : t('compliance.open')}
          </button>
        </div>
      )}
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      {read?.state === 'none' && <p className="text-cream-dim text-sm">{t('compliance.none')}</p>}
      {read?.state === 'destroyed' && <p className="text-cream-dim text-sm">{t('compliance.destroyed', { at: new Date(read.destroyedAt).toLocaleString() })}</p>}
      {read?.state === 'kept' && (
        <div className="space-y-3">
          <p className="text-cream-dim text-xs">
            {t('compliance.kept', {
              version: read.version,
              until: read.retainUntil ? new Date(read.retainUntil).toLocaleDateString() : t('compliance.untilOpen'),
            })}
          </p>
          {section(t('compliance.parties'), read.record.parties)}
          {section(t('compliance.amounts'), read.record.amounts)}
          {section(t('compliance.goods'), read.record.goods)}
          {section(t('compliance.transactions'), read.record.transactions)}
          {section(t('compliance.deal'), read.record.deal)}
          <button className="btn text-xs" onClick={() => { setRead(null); setReason(''); }}>{t('compliance.close')}</button>
        </div>
      )}
      <div>
        <h3 className="text-cream text-sm font-medium mb-1">{t('compliance.accessLog')}</h3>
        {log.length === 0 ? <p className="text-cream-dim/60 text-xs">{t('compliance.noAccess')}</p> : (
          <ul className="text-xs space-y-1">
            {log.map((a) => (
              <li key={a.id} className="flex gap-3">
                <span className="text-cream-dim/70 font-mono">{new Date(a.at).toLocaleString()}</span>
                <span className="text-cream font-mono">{a.actor}</span>
                <span className="text-cream-dim">{a.reason}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
