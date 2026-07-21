import { useState } from 'react';
import { UserProvider } from './user';
import { SessionProvider, useSession } from './session';
import { Login } from './Login';
import { Deals } from './Deals';
import { DealDetail } from './DealDetail';
import { Wallet } from './Wallet';
import { Approvals } from './Approvals';
import { Disputes } from './Disputes';
import { Control } from './Control';
import { Templates } from './Templates';
import { Register } from './Register';
import { useTheme } from './theme';
import { useTranslation } from 'react-i18next';

type View =
  | { name: 'deals' }
  | { name: 'deal'; id: string }
  | { name: 'wallet' }
  | { name: 'approvals' }
  | { name: 'disputes' }
  | { name: 'control' }
  | { name: 'templates' };

function Shell() {
  const { session, logout } = useSession();
  const { t } = useTranslation();
  const isController = session?.role === 'CUSTOMER' && session?.party === 'INSPECTOR';
  const [view, setView] = useState<View>(isController ? { name: 'control' } : { name: 'deals' });

  const isOperator = session?.role === 'OPERATOR';
  const isSettlxOperator = isOperator && session?.institution === 'SETTLX';
  const isCustomer = session?.role === 'CUSTOMER';
  const badge = isOperator ? session?.institution : session?.party;

  const { theme, toggle } = useTheme();
  const { i18n } = useTranslation();

  const navCls = (active: boolean) =>
    `text-sm transition-colors ${active ? 'text-gold' : 'text-cream-dim hover:text-cream'}`;

  return (
    <div className="min-h-screen bg-ink-900 text-cream font-serif">
      <header className="border-b border-ink-600 px-6 py-4 flex items-center gap-8">
        <span className="text-xl tracking-wide">Settl<span className="text-gold">X</span></span>
        <nav className="flex items-center gap-6">
          {isController && (
            <button onClick={() => setView({ name: 'control' })} className={navCls(view.name === 'control')}>{t('nav.control')}</button>
          )}
          <button onClick={() => setView({ name: 'deals' })} className={navCls(view.name === 'deals' || view.name === 'deal')}>{t('nav.deals')}</button>
          {isOperator && (
            <button onClick={() => setView({ name: 'approvals' })} className={navCls(view.name === 'approvals')}>{t('nav.approvals')}</button>
          )}
          {isOperator && (
            <button onClick={() => setView({ name: 'disputes' })} className={navCls(view.name === 'disputes')}>{t('nav.disputes')}</button>
          )}
          {isSettlxOperator && (
            <button onClick={() => setView({ name: 'templates' })} className={navCls(view.name === 'templates')}>{t('nav.templates')}</button>
          )}
          {isCustomer && (
            <button onClick={() => setView({ name: 'wallet' })} className={navCls(view.name === 'wallet')}>{t('nav.wallet')}</button>
          )}
        </nav>
        <div className="ml-auto flex items-center gap-4">
          <select
            value={i18n.language}
            onChange={(e) => {
              i18n.changeLanguage(e.target.value);
              localStorage.setItem('settlx-lang', e.target.value);
            }}
            className="bg-transparent border border-ink-600 rounded-md px-2 py-0.5 text-xs text-cream-dim hover:text-cream focus:outline-none"
          >
            <option value="en">EN</option>
            <option value="fr">FR</option>
          </select>
          <button
            onClick={toggle}
            className="text-cream-dim hover:text-cream text-sm transition-colors"
            title={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}
          >
            {theme === 'dark' ? t('nav.light') : t('nav.dark')}
          </button>
          <span className="px-2.5 py-0.5 rounded-full border border-gold/40 text-gold text-[11px] tracking-wide">{badge}</span>
          <span className="text-cream-dim/60 text-xs">{session?.email}</span>
          <button onClick={logout} className="text-cream-dim hover:text-cream text-sm transition-colors">{t('nav.signOut')}</button>
        </div>
      </header>
      <main className="max-w-5xl mx-auto px-6 py-10">
        {view.name === 'deals' && <Deals onOpen={(id) => setView({ name: 'deal', id })} />}
        {view.name === 'deal' && <DealDetail id={view.id} onBack={() => setView({ name: 'deals' })} />}
        {view.name === 'approvals' && isOperator && <Approvals onOpen={(id) => setView({ name: 'deal', id })} />}
        {view.name === 'disputes' && isOperator && <Disputes onOpen={(id) => setView({ name: 'deal', id })} />}
        {view.name === 'wallet' && isCustomer && <Wallet />}
        {view.name === 'control' && isController && <Control />}
        {view.name === 'templates' && isSettlxOperator && <Templates />}
      </main>
    </div>
  );
}

function Gate() {
  const { session, loading } = useSession();
  const { t } = useTranslation();
  if (window.location.pathname === '/register') return <Register />;
  if (loading) {
    return (
      <div className="min-h-screen bg-ink-900 text-cream-dim font-serif flex items-center justify-center">
        <span className="text-sm tracking-wide">{t('common.loading')}</span>
      </div>
    );
  }
  if (!session) return <Login />;
  return <Shell />;
}

export default function App() {
  return (
    <SessionProvider>
      <UserProvider>
        <Gate />
      </UserProvider>
    </SessionProvider>
  );
}
