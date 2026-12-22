import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import QRCode from 'qrcode';
import { Check, Copy, ExternalLink } from 'lucide-react';
import type { RailDeposit } from './api';
import { btcToPay, fmtBtc } from './btc';
import { isTestNetwork, railLabel } from './rail-names';
import { StatusPill } from './components/StatusPill';
import { TestNetworkNotice } from './components/TestNetworkNotice';

/** A button that copies `value` and says it did; when the browser refuses, it says to select the text instead. */
function CopyButton({ value, label }: { value: string; label: string }) {
  const { t } = useTranslation();
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const back = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(back.current), []);
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setState('copied'); } catch { setState('failed'); }
    clearTimeout(back.current);
    back.current = setTimeout(() => setState('idle'), 2500);
  };
  return (
    <button type="button" className="btn text-xs inline-flex items-center gap-1.5 shrink-0" onClick={() => void copy()}>
      {state === 'copied' ? <Check size={12} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={12} />}
      <span aria-live="polite">{state === 'copied' ? t('btc.pay.copied') : state === 'failed' ? t('btc.pay.copyFailed') : label}</span>
    </button>
  );
}

/**
 * Paying a deposit in bitcoin: the amount, the address and the network, each
 * on its own line with its own copy button, and the payment link of the API
 * (as a link and as a QR code) that fills in the first two. Once a part has
 * arrived it asks for the rest; the link, made for the whole amount, is then
 * left out and the code carries the address alone.
 */
export function BtcPayCard({ deposit, feePct, onSent }: {
  deposit: RailDeposit;
  /** The transfer fee as a percentage, for the text. */
  feePct: string;
  /** The buyer says the payment left. Left out where the card is only looked at again. */
  onSent?: () => void;
}) {
  const { t } = useTranslation();
  const pay = btcToPay(deposit);
  const chain = railLabel(deposit.network);
  const [qr, setQr] = useState('');
  const code = pay.uri ?? pay.address;
  useEffect(() => {
    let stop = false;
    setQr('');
    QRCode.toDataURL(code, { margin: 1, width: 168, color: { dark: '#1a1a1a', light: '#ffffff' } }).then((x) => { if (!stop) setQr(x); }).catch(() => {});
    return () => { stop = true; };
  }, [code]);
  const scan = pay.uri ? t('btc.pay.scan') : t('btc.pay.scanAddress');

  return (
    <div className="rounded-xl border border-gold/30 p-4 space-y-4">
      <TestNetworkNotice network={deposit.network} />
      {pay.rest && <p className="text-sm text-cream">{t('btc.fund.partly', { received: fmtBtc(deposit.received), amount: fmtBtc(deposit.amount) })}</p>}
      <div className="flex flex-wrap items-start gap-5">
        <div className="flex-1 min-w-[15rem] space-y-4">
          <div>
            <div className="label mb-1">{pay.rest ? t('btc.pay.titleRest') : t('btc.pay.title')}</div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <p className="text-2xl font-semibold text-gold tracking-tight break-all">{pay.amount} <span className="text-base font-normal text-cream-dim">BTC</span></p>
              <CopyButton value={pay.amount} label={t('btc.pay.copyAmount')} />
            </div>
            <p className="text-cream-dim text-xs mt-1">{t('btc.sats', { sats: BigInt(pay.sats).toLocaleString() })}</p>
          </div>
          <div>
            <div className="label mb-1">{t('btc.pay.address')}</div>
            <p className="font-mono text-sm break-all text-cream bg-ink-800/60 rounded-lg p-2 mb-2">{pay.address}</p>
            <CopyButton value={pay.address} label={t('btc.pay.copyAddress')} />
          </div>
          <div>
            <div className="label mb-1">{t('btc.pay.network')}</div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <span className="text-cream font-medium">{chain}</span>
              {isTestNetwork(deposit.network) && <StatusPill label={t('btc.testNetwork')} tone="gold" />}
              <CopyButton value={chain} label={t('btc.pay.copyNetwork')} />
            </div>
          </div>
        </div>
        {qr && (
          <div className="w-[168px] space-y-2">
            <img src={qr} alt={scan} className="w-[168px] h-[168px] rounded-lg bg-white p-1" />
            <p className="text-cream-dim text-xs">{scan}</p>
          </div>
        )}
      </div>
      <ul className="text-xs text-cream-dim list-disc pl-5 space-y-1">
        {!pay.rest && <li>{t('btc.pay.feeIncluded', { pct: feePct, fee: fmtBtc(deposit.fee), net: fmtBtc(deposit.net) })}</li>}
        <li>{t('btc.pay.walletFee')}</li>
        <li>{t('btc.pay.onlyNetwork', { chain })}</li>
        <li>{t('btc.pay.time')}</li>
      </ul>
      {(onSent || pay.uri) && (
        <div className="flex flex-wrap gap-2">
          {pay.uri && <a className="btn text-sm inline-flex items-center gap-1.5" href={pay.uri}><ExternalLink size={13} />{t('btc.pay.openWallet')}</a>}
          {onSent && <button type="button" className="btn-gold text-sm" onClick={onSent}>{t('payModal.iSent')}</button>}
        </div>
      )}
    </div>
  );
}
