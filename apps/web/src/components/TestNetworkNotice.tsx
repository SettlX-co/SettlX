import { useTranslation } from 'react-i18next';
import { FlaskConical } from 'lucide-react';
import { isTestNetwork, railLabel } from '../rail-names';

/** Said out loud wherever someone is about to give an address or send money on a Bitcoin test network; nothing on a real one. */
export function TestNetworkNotice({ network }: { network: string }) {
  const { t } = useTranslation();
  if (!isTestNetwork(network)) return null;
  return (
    <div className="rounded-xl border-2 border-amber-600/60 dark:border-amber-400/50 bg-amber-500/10 p-3 flex items-start gap-3">
      <FlaskConical size={18} className="text-amber-700 dark:text-amber-300 shrink-0 mt-0.5" />
      <div>
        <p className="font-semibold text-amber-700 dark:text-amber-300">{t('btc.testTitle', { chain: railLabel(network) })}</p>
        <p className="text-cream text-sm">{t('btc.testBody')}</p>
        {network === 'bitcoin-testnet' && <p className="text-cream text-sm">{t('btc.testOthers')}</p>}
      </div>
    </div>
  );
}
