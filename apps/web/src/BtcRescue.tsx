import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import { RESCUES, rescueIdOk, rescueRefusal, type Rescue } from './btc-rescue';
import { ConfirmDialog } from './components/Modal';

const CALL: Record<Rescue, (id: string) => ReturnType<typeof api.abandonBitcoinSweep>> = {
  sweep: (id) => api.abandonBitcoinSweep(id),
  unsigned: (id) => api.abandonUnsignedBitcoinPayment(id),
  conflicted: (id) => api.abandonConflictedBitcoinPayment(id),
};

/**
 * SettlX operators, on the Bitcoin rail: giving up a transaction that can no
 * longer go through. Each action says when it applies and what it leaves to
 * do before anything can be pressed, says it again in the confirmation, then
 * asks for the passkey. The server proves it on the chain or changes nothing.
 */
export function BtcRescue({ open, onDone }: { open: boolean; onDone: () => void }) {
  const { t } = useTranslation();
  const [ids, setIds] = useState<Record<Rescue, string>>({ sweep: '', unsigned: '', conflicted: '' });
  const [asking, setAsking] = useState<Rescue | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ action: Rescue; ok: boolean; text: string } | null>(null);

  const giveUp = async (action: Rescue) => {
    setBusy(true); setResult(null);
    try {
      await CALL[action](ids[action].trim());
      setResult({ action, ok: true, text: t(`btc.rescue.${action}.done`) });
      setIds((x) => ({ ...x, [action]: '' }));
      onDone();
    } catch (e) {
      setResult({ action, ok: false, text: rescueRefusal(e, t) });
    } finally {
      setBusy(false); setAsking(null);
    }
  };

  return (
    <details open={open} className="rounded-xl border border-ink-600 p-4">
      <summary className="text-cream font-medium cursor-pointer select-none">{t('btc.rescue.title')}</summary>
      <div className="mt-3 space-y-4">
        <p className="text-cream-dim text-sm">{t('btc.rescue.intro')}</p>
        {RESCUES.map((action) => {
          const id = ids[action].trim();
          const ok = rescueIdOk(action, id);
          return (
            <div key={action} className="border-t border-ink-600/60 pt-4 space-y-2 text-sm">
              <h4 className="text-cream font-medium">{t(`btc.rescue.${action}.title`)}</h4>
              <p className="text-cream-dim">{t(`btc.rescue.${action}.when`)}</p>
              <p className="text-cream">{t(`btc.rescue.${action}.effect`)}</p>
              <div className="flex flex-wrap items-end gap-2">
                <label className="block flex-1 min-w-[16rem]">
                  <span className="label block mb-1.5">{t(action === 'sweep' ? 'btc.rescue.sweepId' : 'btc.rescue.payoutRef')}</span>
                  <input className="field w-full font-mono text-xs" value={ids[action]} spellCheck={false} autoComplete="off" disabled={busy}
                    onChange={(e) => { setResult(null); setIds((x) => ({ ...x, [action]: e.target.value })); }} />
                </label>
                <button type="button" disabled={busy || !ok} onClick={() => setAsking(action)}
                  className="btn text-sm border-red-600/50 text-red-700 dark:border-red-500/40 dark:text-red-300 hover:border-red-500">
                  {t('btc.rescue.button')}
                </button>
              </div>
              {id && !ok && <p className="text-red-600 dark:text-red-400 text-xs">{t(action === 'sweep' ? 'btc.rescue.badSweepId' : 'btc.rescue.badPayoutRef')}</p>}
              {result?.action === action && (
                <p role="status" className={result.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600 dark:text-red-400'}>{result.text}</p>
              )}
            </div>
          );
        })}
      </div>
      {asking && (
        <ConfirmDialog danger busy={busy} title={t(`btc.rescue.${asking}.title`)} message={t(`btc.rescue.${asking}.effect`)}
          confirmLabel={t('btc.rescue.confirm')} cancelLabel={t('btc.rescue.keep')}
          onConfirm={() => void giveUp(asking)} onCancel={() => { if (!busy) setAsking(null); }}>
          <p className="font-mono text-xs break-all text-cream bg-ink-800/60 rounded-lg p-2">{ids[asking].trim()}</p>
        </ConfirmDialog>
      )}
    </details>
  );
}
