import { useTranslation } from 'react-i18next';
import { isBitcoinNetwork, isEvmNetwork, railLabel } from '../rail-names';
import { btcAddressProblem, btcAddressStarts } from '../btc-address';
import type { BankAccount, Rail, Rails } from '../api';
import { SelectModal } from './SelectModal';

/**
 * The pieces a public deal asks for on its one rail: a verified bank account
 * in the deal's currency (fiat), or a wallet on the deal's chain (crypto).
 * Shared by the buyer's form and the seller's acceptance, which ask for the
 * same things for the two ends of the same deal.
 */

export function railsOf(rails: Rails | null | undefined): Rail[] {
  return rails === 'BOTH' ? ['FIAT', 'CRYPTO'] : rails ? [rails] : [];
}

/**
 * The shape of an address on a chain: a 0x address on Ethereum, a G... key on
 * Stellar, an address of that very network on Bitcoin. Only the shape, to catch a typo before the round trip: the server
 * checks it for real (a Stellar key's checksum included).
 */
export function walletFormatOk(chain: string, address: string): boolean {
  const a = address.trim();
  if (isEvmNetwork(chain) || chain.startsWith('ethereum-') || chain.startsWith('bnb-')) return /^0x[0-9a-fA-F]{40}$/.test(a);
  if (isBitcoinNetwork(chain)) return btcAddressProblem(chain, a) === null;
  if (chain.startsWith('stellar-')) return /^G[A-Z2-7]{55}$/.test(a);
  return false;
}

/** What to say of a wallet typed for `chain` that does not have its shape, or null: nothing typed yet, or nothing to say. */
export function walletProblem(chain: string, address: string, t: (key: string, opts?: Record<string, unknown>) => string): string | null {
  if (!address.trim() || walletFormatOk(chain, address)) return null;
  if (!isBitcoinNetwork(chain)) return t('deals.walletInvalidFor', { chain: railLabel(chain) });
  return t(`btc.address.${btcAddressProblem(chain, address)}`, { chain: railLabel(chain), starts: btcAddressStarts(chain).join(', ') });
}

/** "Label, bank, ending 1234": enough to tell two accounts in one currency apart. */
export function bankAccountLabel(a: BankAccount): string {
  const name = a.label || a.bankName || a.holderName;
  const tail = a.accountNumber.replace(/\s+/g, '').slice(-4);
  return `${name} · …${tail}`;
}

/**
 * Pick one of my verified bank accounts in `currency`. With none, say why
 * (none at all, or waiting for SettlX to verify) and link to the profile where
 * they are added: only a verified account can be chosen for a deal.
 */
export function VerifiedAccountPicker({ accounts, currency, value, onChange, onProfile, title }: {
  accounts: BankAccount[];
  currency: string;
  value: string;
  onChange: (id: string) => void;
  onProfile?: () => void;
  title: string;
}) {
  const { t } = useTranslation();
  const inCurrency = accounts.filter((a) => a.currency === currency);
  const verified = inCurrency.filter((a) => !!a.verifiedAt);

  if (verified.length === 0) {
    return (
      <div className="space-y-1.5">
        <p className="text-cream-dim text-sm">
          {t(inCurrency.length > 0 ? 'deals.accountsAwaiting' : 'deals.noVerifiedAccount', { currency })}
        </p>
        {onProfile && (
          <button type="button" onClick={onProfile} className="text-gold hover:text-gold-soft text-sm">
            {t('deals.goToBankAccounts')}
          </button>
        )}
      </div>
    );
  }
  return (
    <SelectModal value={value} title={title} placeholder={t('deals.pickAccount')}
      options={verified.map((a) => ({ value: a.id, label: bankAccountLabel(a) }))}
      onChange={onChange} />
  );
}
