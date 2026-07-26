import { useState } from 'react';
import { UserProvider } from './user';
import { SessionProvider, useSession } from './session';
import { Login } from './Login';
import { Deals } from './Deals';
import { DealDetail } from './DealDetail';
import { Wallet } from './Wallet';
import { Approvals } from './Approvals';
import { Disputes } from './Disputes';
import { Treasury } from './Treasury';
import { Dashboard } from './Dashboard';
import { BankTransfers } from './BankTransfers';
import { Control } from './Control';
import { Templates } from './Templates';
import { Register } from './Register';
import { useTheme } from './theme';
import { StatusPill } from './components/StatusPill';
import {
  Menu, X, LayoutDashboard, FileText, GitPullRequest, AlertTriangle,
  Landmark, FileEdit, Wallet as WalletIcon, ClipboardCheck, Sun, Moon, LogOut, Globe, Building2,
} from 'lucide-react';
import { Spinner } from './components/Loading';
import { ToastProvider } from './toast';
import { useTranslation } from 'react-i18next';

type View =
  | { name: 'dashboard' }
  | { name: 'deals' }
  | { name: 'deal'; id: string }
  | { name: 'wallet' }
  | { name: 'approvals' }
  | { name: 'disputes' }
  | { name: 'treasury' }
  | { name: 'bankTransfers' }
  | { name: 'control' }
  | { name: 'templates' };

function Shell() {
  const { session, logout } = useSession();
  const { t } = useTranslation();
  const isController = session?.role === 'CUSTOMER' && session?.party === 'INSPECTOR';
  const isOperator = session?.role === 'OPERATOR';
  const [view, setView] = useState<View>(
    isController ? { name: 'control' } : isOperator ? { name: 'dashboard' } : { name: 'deals' },
  );
  const [mobileOpen, setMobileOpen] = useState(false);

  const isSettlxOperator = isOperator && session?.institution === 'SETTLX';
  const isCustomer = session?.role === 'CUSTOMER';
  const badge = isOperator ? session?.institution : session?.party;

  const { theme, toggle } = useTheme();
  const { i18n } = useTranslation();

  const navCls = (active: boolean) =>
    `text-sm transition-colors inline-flex items-center gap-1.5 ${active ? 'text-gold' : 'text-cream-dim hover:text-cream'}`;

  return (
    <div className="min-h-screen bg-ink-900 text-cream font-serif">
      <header className="border-b border-ink-600 px-4 sm:px-6 py-4">
        <div className="flex items-center gap-4 sm:gap-8">
          <span className="text-xl tracking-wide">Settl<span className="text-gold">X</span></span>
          <nav className="hidden md:flex items-center gap-6">
            {isController && (
              <button onClick={() => setView({ name: 'control' })} className={navCls(view.name === 'control')}><ClipboardCheck size={15} />{t('nav.control')}</button>
            )}
            {isOperator && (
              <button onClick={() => setView({ name: 'dashboard' })} className={navCls(view.name === 'dashboard')}><LayoutDashboard size={15} />{t('nav.dashboard')}</button>
            )}
            <button onClick={() => setView({ name: 'deals' })} className={navCls(view.name === 'deals' || view.name === 'deal')}><FileText size={15} />{t('nav.deals')}</button>
            {isOperator && (
              <button onClick={() => setView({ name: 'approvals' })} className={navCls(view.name === 'approvals')}><GitPullRequest size={15} />{t('nav.approvals')}</button>
            )}
            {isOperator && (
              <button onClick={() => setView({ name: 'disputes' })} className={navCls(view.name === 'disputes')}><AlertTriangle size={15} />{t('nav.disputes')}</button>
            )}
            {isOperator && (
              <button onClick={() => setView({ name: 'treasury' })} className={navCls(view.name === 'treasury')}><Landmark size={15} />{t('nav.treasury')}</button>
            )}
            {isOperator && (
              <button onClick={() => setView({ name: 'bankTransfers' })} className={navCls(view.name === 'bankTransfers')}><Building2 size={15} />{t('nav.bankTransfers')}</button>
            )}
            {isSettlxOperator && (
              <button onClick={() => setView({ name: 'templates' })} className={navCls(view.name === 'templates')}><FileEdit size={15} />{t('nav.templates')}</button>
            )}
            {isCustomer && (
              <button onClick={() => setView({ name: 'wallet' })} className={navCls(view.name === 'wallet')}><WalletIcon size={15} />{t('nav.wallet')}</button>
            )}
          </nav>
          <div className="hidden md:flex ml-auto items-center gap-4">
            <div className="flex items-center gap-1.5 text-cream-dim">
              <Globe size={14} />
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
            </div>
            <button
              onClick={toggle}
              className="text-cream-dim hover:text-cream transition-colors"
              title={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}
              aria-label={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <StatusPill label={badge ?? ''} tone="gold" />
            <span className="text-cream-dim/60 text-xs">{session?.email}</span>
            <button onClick={logout} className="text-cream-dim hover:text-cream text-sm transition-colors inline-flex items-center gap-1.5" title={t('nav.signOut')}>
              <LogOut size={15} />{t('nav.signOut')}
            </button>
          </div>
          <button
            onClick={() => setMobileOpen((o) => !o)}
            className="md:hidden ml-auto text-cream-dim hover:text-cream"
            aria-label={t('nav.menu')}
          >
            {mobileOpen ? <X size={22} /> : <Menu size={22} />}
          </button>
        </div>

        {mobileOpen && (
          <div className="md:hidden mt-4 pt-4 border-t border-ink-600 space-y-4">
            <nav className="flex flex-col gap-1">
              {isController && (
                <button onClick={() => { setView({ name: 'control' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'control')}`}><ClipboardCheck size={15} />{t('nav.control')}</button>
              )}
              {isOperator && (
                <button onClick={() => { setView({ name: 'dashboard' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'dashboard')}`}><LayoutDashboard size={15} />{t('nav.dashboard')}</button>
              )}
              <button onClick={() => { setView({ name: 'deals' }); setMobileOpen(false); }}
                className={`text-left py-1.5 ${navCls(view.name === 'deals' || view.name === 'deal')}`}><FileText size={15} />{t('nav.deals')}</button>
              {isOperator && (
                <button onClick={() => { setView({ name: 'approvals' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'approvals')}`}><GitPullRequest size={15} />{t('nav.approvals')}</button>
              )}
              {isOperator && (
                <button onClick={() => { setView({ name: 'disputes' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'disputes')}`}><AlertTriangle size={15} />{t('nav.disputes')}</button>
              )}
              {isOperator && (
                <button onClick={() => { setView({ name: 'treasury' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'treasury')}`}><Landmark size={15} />{t('nav.treasury')}</button>
              )}
              {isOperator && (
                <button onClick={() => { setView({ name: 'bankTransfers' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'bankTransfers')}`}><Building2 size={15} />{t('nav.bankTransfers')}</button>
              )}
              {isSettlxOperator && (
                <button onClick={() => { setView({ name: 'templates' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'templates')}`}><FileEdit size={15} />{t('nav.templates')}</button>
              )}
              {isCustomer && (
                <button onClick={() => { setView({ name: 'wallet' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'wallet')}`}><WalletIcon size={15} />{t('nav.wallet')}</button>
              )}
            </nav>
            <div className="flex items-center flex-wrap gap-3 pt-3 border-t border-ink-600/50">
              <div className="flex items-center gap-1.5 text-cream-dim">
                <Globe size={14} />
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
              </div>
              <button onClick={toggle} className="text-cream-dim hover:text-cream transition-colors" aria-label={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}>
                {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
              </button>
              <StatusPill label={badge ?? ''} tone="gold" />
              <span className="text-cream-dim/60 text-xs">{session?.email}</span>
              <button onClick={logout} className="text-cream-dim hover:text-cream transition-colors ml-auto" title={t('nav.signOut')} aria-label={t('nav.signOut')}>
                <LogOut size={16} />
              </button>
            </div>
          </div>
        )}
      </header>
      <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-10">
        {view.name === 'dashboard' && isOperator && <Dashboard />}
        {view.name === 'deals' && <Deals onOpen={(id) => setView({ name: 'deal', id })} />}
        {view.name === 'deal' && <DealDetail id={view.id} onBack={() => setView({ name: 'deals' })} />}
        {view.name === 'approvals' && isOperator && <Approvals onOpen={(id) => setView({ name: 'deal', id })} />}
        {view.name === 'disputes' && isOperator && <Disputes onOpen={(id) => setView({ name: 'deal', id })} />}
        {view.name === 'treasury' && isOperator && <Treasury />}
        {view.name === 'bankTransfers' && isOperator && <BankTransfers />}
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
      <div className="min-h-screen bg-ink-900 text-cream-dim font-serif flex items-center justify-center gap-2">
        <Spinner size={16} />
        <span className="text-sm tracking-wide">{t('common.loading')}</span>
      </div>
    );
  }
  if (!session) return <Login />;
  return <Shell />;
}

export default function App() {
  return (
    <ToastProvider>
      <SessionProvider>
        <UserProvider>
          <Gate />
        </UserProvider>
      </SessionProvider>
    </ToastProvider>
  );
}
