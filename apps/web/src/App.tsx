import { useEffect, useState } from 'react';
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
import { Admin } from './Admin';
import { Register } from './Register';
import { useTheme } from './theme';
import { StatusPill } from './components/StatusPill';
import {
  Menu, X, LayoutDashboard, FileText, GitPullRequest, AlertTriangle,
  Landmark, FileEdit, Wallet as WalletIcon, ClipboardCheck, Sun, Moon, LogOut, Building2, Users,
} from 'lucide-react';
import { Spinner } from './components/Loading';
import { Logomark } from './components/Logomark';
import { LangSwitch } from './components/LangSwitch';
import { AssistantChat } from './components/AssistantChat';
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
  | { name: 'templates' }
  | { name: 'admin' };

function Shell() {
  const { session, logout } = useSession();
  const { t } = useTranslation();
  const isController = session?.role === 'CUSTOMER' && session?.party === 'INSPECTOR';
  const isOperator = session?.role === 'OPERATOR';
  const [view, setView] = useState<View>(
    isController ? { name: 'control' } : isOperator ? { name: 'dashboard' } : { name: 'deals' },
  );
  const [mobileOpen, setMobileOpen] = useState(false);

  // A browser tab titled "SettlX" for every single page is useless once
  // someone (an operator especially) has several open at once — Deals vs
  // Wallet vs Approvals should be distinguishable at a glance. The 'deal'
  // view is the one exception: it sets its own title once it knows the
  // deal's reference (see DealDetail.tsx), so it's skipped here.
  useEffect(() => {
    if (view.name === 'deal') return;
    const labelKey: Record<Exclude<View['name'], 'deal'>, string> = {
      dashboard: 'nav.dashboard', deals: 'nav.deals', wallet: 'nav.wallet',
      approvals: 'nav.approvals', disputes: 'nav.disputes', treasury: 'nav.treasury',
      bankTransfers: 'nav.bankTransfers', control: 'nav.control',
      templates: 'nav.templates', admin: 'nav.admin',
    };
    document.title = `${t(labelKey[view.name])} — SettlX`;
  }, [view, t]);

  const isSettlxOperator = isOperator && session?.institution === 'SETTLX';
  const isCustomer = session?.role === 'CUSTOMER';
  const badge = isOperator ? session?.institution : session?.party;

  const { theme, toggle } = useTheme();
  const { i18n } = useTranslation();

  const navCls = (active: boolean) =>
    `text-sm font-sans transition-all duration-200 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full ${
      active ? 'text-gold bg-gold/10' : 'text-cream-dim hover:text-cream hover:bg-ink-700/60'
    }`;

  return (
    <div className="min-h-screen bg-ink-900 text-cream font-sans">
      <header className="sticky top-0 z-30 border-b border-ink-600 bg-ink-900/80 backdrop-blur-md px-4 sm:px-6 py-3.5">
        <div className="flex items-center gap-4 sm:gap-6">
          <span className="flex items-center gap-2.5">
            <Logomark size={28} />
            <span className="text-xl tracking-wide font-serif">Settl<span className="text-gold">X</span></span>
          </span>
          <nav className="hidden md:flex items-center gap-1">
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
            {isSettlxOperator && (
              <button onClick={() => setView({ name: 'admin' })} className={navCls(view.name === 'admin')}><Users size={15} />{t('nav.admin')}</button>
            )}
            {isCustomer && (
              <button onClick={() => setView({ name: 'wallet' })} className={navCls(view.name === 'wallet')}><WalletIcon size={15} />{t('nav.wallet')}</button>
            )}
          </nav>
          <div className="hidden md:flex ml-auto items-center gap-4">
            <LangSwitch value={i18n.language} onChange={(code) => {
              i18n.changeLanguage(code);
              localStorage.setItem('settlx-lang', code);
            }} />
            <button
              onClick={toggle}
              className="icon-btn"
              title={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}
              aria-label={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <StatusPill label={badge ?? ''} tone="gold" />
            <span className="text-cream-dim/60 text-xs">{session?.email}</span>
            <button onClick={logout} className="text-cream-dim hover:text-cream text-sm transition-colors inline-flex items-center gap-1.5 rounded-full px-2.5 py-1.5 hover:bg-ink-700/60" title={t('nav.signOut')}>
              <LogOut size={15} />{t('nav.signOut')}
            </button>
          </div>
          <button
            onClick={() => setMobileOpen((o) => !o)}
            className="icon-btn md:hidden ml-auto"
            aria-label={t('nav.menu')}
          >
            {mobileOpen ? <X size={20} /> : <Menu size={20} />}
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
              {isSettlxOperator && (
                <button onClick={() => { setView({ name: 'admin' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'admin')}`}><Users size={15} />{t('nav.admin')}</button>
              )}
              {isCustomer && (
                <button onClick={() => { setView({ name: 'wallet' }); setMobileOpen(false); }}
                  className={`text-left py-1.5 ${navCls(view.name === 'wallet')}`}><WalletIcon size={15} />{t('nav.wallet')}</button>
              )}
            </nav>
            <div className="flex items-center flex-wrap gap-3 pt-3 border-t border-ink-600/50">
              <LangSwitch value={i18n.language} onChange={(code) => {
                i18n.changeLanguage(code);
                localStorage.setItem('settlx-lang', code);
              }} />
              <button onClick={toggle} className="icon-btn" aria-label={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}>
                {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
              </button>
              <StatusPill label={badge ?? ''} tone="gold" />
              <span className="text-cream-dim/60 text-xs">{session?.email}</span>
              <button onClick={logout} className="icon-btn ml-auto" title={t('nav.signOut')} aria-label={t('nav.signOut')}>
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
        {view.name === 'admin' && isSettlxOperator && <Admin />}
      </main>
      <AssistantChat />
    </div>
  );
}

function Gate() {
  const { session, loading } = useSession();
  const { t } = useTranslation();
  if (window.location.pathname === '/register') return <Register />;
  if (loading) {
    return (
      <div className="min-h-screen bg-ink-900 text-cream-dim font-sans flex items-center justify-center gap-2">
        <Spinner size={16} />
        <span className="text-sm tracking-wide">{t('common.loading')}</span>
      </div>
    );
  }
  if (!session) return <Login />;
  return <Shell />;
}

export default function App() {
  const { i18n } = useTranslation();
  // index.html hardcodes lang="en" — switching the UI to French via
  // LangSwitch never touched it, so screen readers kept applying English
  // pronunciation rules to French text, and browsers offering to auto-
  // translate the page used the wrong source-language hint. Synced here
  // (App is the one component always mounted, Login/Register included) so
  // it's correct from first paint and on every language change.
  useEffect(() => {
    document.documentElement.lang = i18n.language;
  }, [i18n.language]);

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
