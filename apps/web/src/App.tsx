import { useEffect, useRef, useState, lazy, Suspense } from 'react';
import { api, setAccountSecureOnlyHandler } from './api';
import type { InspectionQueueRow, Mode } from './api';
import { UserProvider } from './user';
import { SessionProvider, useSession } from './session';
import { Login } from './Login';
import { Deals } from './Deals';
import { DealDetail } from './DealDetail';
import { Wallet } from './Wallet';
import { Verification } from './Verification';
import { KycQueue } from './KycQueue';
import { Approvals } from './Approvals';
import { Disputes } from './Disputes';
import { Treasury } from './Treasury';
import { Dashboard } from './Dashboard';
import { BankTransfers } from './BankTransfers';
import { BankDesk } from './BankDesk';
import { Inspections } from './Inspections';
import { Lending } from './Lending';
import { Templates } from './Templates';
import { Admin } from './Admin';
import { BankAccounts } from './BankAccounts';
import { Register } from './Register';
import { OPEN_DEAL_KEY } from './invite-refusal';
import { useTheme } from './theme';
import {
  Menu, X, LayoutDashboard, FileText, GitPullRequest, AlertTriangle,
  Landmark, FileEdit, Wallet as WalletIcon, ClipboardCheck, Sun, Moon, LogOut, Building2, Users,
  ShieldCheck, KeyRound, MoreVertical, ChevronLeft, BookOpen, Landmark as BankIcon, Banknote, HandCoins,
} from 'lucide-react';
import { AppShellSkeleton, Skeleton } from './components/Loading';
import { Logomark } from './components/Logomark';
import { LangSwitch } from './components/LangSwitch';
import { AssistantChat } from './components/AssistantChat';
import { ToastProvider, useToast } from './toast';
import { useTranslation } from 'react-i18next';

// The `qrcode` library only ever benefits this one settings page, so it's
// worth the split — otherwise it ships in every user's initial bundle for a
// page most people never open.
const Security = lazy(() => import('./Security').then((m) => ({ default: m.Security })));
// Lazy: it pulls in ethers, which is most of a megabyte, and only this one
// screen needs it. Loading it with the shell would slow every other page
// down for a view most sessions never open.
const SecurexSettlement = lazy(() => import('./SecurexSettlement'));
const VaultPanel = lazy(() => import('./VaultPanel'));
const ChangePassword = lazy(() => import('./ChangePassword'));
const HowTo = lazy(() => import('./HowTo'));

type View =
  | { name: 'dashboard' }
  | { name: 'deals' }
  | { name: 'deal'; id: string }
  | { name: 'wallet' }
  | { name: 'approvals' }
  | { name: 'disputes' }
  | { name: 'treasury' }
  | { name: 'bankTransfers' }
  | { name: 'bankDesk' }
  | { name: 'inspections' }
  | { name: 'lending' }
  | { name: 'templates' }
  | { name: 'admin' }
  | { name: 'verification' }
  | { name: 'kyc' }
  | { name: 'security' }
  | { name: 'profile' }
  | { name: 'securex' }
  | { name: 'vault' }
  | { name: 'howto' };

/** Read when the app opens; Shell clears it once mounted, so a reload or a later sign-in lands on the home page. */
function dealToOpen(): string | null {
  try { return sessionStorage.getItem(OPEN_DEAL_KEY) || null; } catch { return null; }
}
/** The register page, at the root or under the app's base path (SETTLX_BASE). */
const isRegisterPath = (path: string) => path === '/register' || path === `${import.meta.env.BASE_URL}register`;

function Shell() {
  const { session, logout, webauthnRequired } = useSession();

  const { t } = useTranslation();
  // useToast() hands back a fresh object each render; the handler below keeps the latest in a ref.
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const isController = session?.role === 'CUSTOMER' && session?.party === 'INSPECTOR';
  const isOperator = session?.role === 'OPERATOR';
  // An inspector account from the retired in-house flow lands on the deals it can still read.
  const [view, setView] = useState<View>(() => {
    const dealId = isOperator ? null : dealToOpen();
    return dealId ? { name: 'deal', id: dealId } : isOperator ? { name: 'dashboard' } : { name: 'deals' };
  });
  useEffect(() => { try { sessionStorage.removeItem(OPEN_DEAL_KEY); } catch { /* storage blocked: nothing to clear */ } }, []);
  const [mobileOpen, setMobileOpen] = useState(false);
  // Desktop only — the mobile drawer is already an open/closed affordance of
  // its own, collapsing it too would be a toggle on top of a toggle.
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('settlx-sidebar-collapsed') === '1');
  useEffect(() => {
    localStorage.setItem('settlx-sidebar-collapsed', collapsed ? '1' : '0');
  }, [collapsed]);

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
      bankTransfers: 'nav.bankTransfers', bankDesk: 'nav.bankDesk', inspections: 'nav.inspections',
      lending: 'lending.nav', templates: 'nav.templates', admin: 'nav.admin', security: 'nav.security',
      verification: 'nav.verification', kyc: 'nav.kyc', securex: 'nav.securex', vault: 'nav.vault',
      howto: 'nav.howto', profile: 'nav.profile',
    };
    document.title = `${t(labelKey[view.name])} — SettlX`;
  }, [view, t]);

  const isSettlxOperator = isOperator && session?.institution === 'SETTLX';
  // Banque Delubac is the fiat custodian: it sees deals and executes transfer
  // orders, and approves nothing. The server refuses every write from it, so
  // any control shown to it is a button that can only produce a 403 — worse
  // than absent, because it implies an authority it does not have.
  const isCustodian = isOperator && session?.institution === 'DELUBAC';
  const isCustomer = session?.role === 'CUSTOMER';
  const badge = isOperator ? session?.institution : session?.party;

  // Sidebar counts of what's actually waiting on this person — the cards on
  // Approvals/Inspections/Disputes already highlight actionable rows once you're
  // on the page, but nothing signaled that before you clicked in. Reusing
  // each page's own (unpaginated) list endpoint keeps this cheap; re-fetched
  // on every navigation so cosigning/resolving something updates the count
  // without needing a dedicated polling loop.
  const [navCounts, setNavCounts] = useState<{ approvals: number; inspections: number; disputes: number; kyc: number }>(
    { approvals: 0, inspections: 0, disputes: 0, kyc: 0 },
  );
  useEffect(() => {
    let cancelled = false;
    if (isOperator) {
      const me = session?.institution;
      Promise.all([
        api.openProposals().catch(() => []),
        api.listDisputes().catch(() => []),
        api.listKyc('PENDING').catch(() => []),
        // The inspection queue is SettlX's alone (requireSettlx): a partner bank's operator would only be refused.
        isSettlxOperator ? api.inspectionQueue().catch((): InspectionQueueRow[] => []) : Promise.resolve<InspectionQueueRow[]>([]),
      ]).then(([proposals, disputes, pendingKyc, orders]) => {
        if (cancelled) return;
        const unsigned = proposals.filter((r) => !me || !r.approvals.some((a) => a.approver === me)).length;
        const stale = disputes.filter((d) => d.disputedAt && Date.now() - new Date(d.disputedAt).getTime() > 3 * 86400_000).length;
        const waiting = orders.filter((o) => o.nextActor === 'OPERATOR').length;
        setNavCounts((c) => ({ ...c, approvals: unsigned, disputes: stale, kyc: pendingKyc.length, inspections: waiting }));
      });
    }
    return () => { cancelled = true; };
  }, [isOperator, isSettlxOperator, session?.institution, view]);

  /**
   * A public customer has no account balance (platform modes): Wallet, with
   * its account, deposit and withdrawal screens, is hidden for them. Unknown
   * until the profile answers, which is treated as "not secure" so a public
   * user never sees the screen flash up first. Re-read on every navigation, so
   * a mode SettlX has just changed shows without signing out.
   */
  const [mode, setMode] = useState<Mode | null>(null);
  // Never carry one user's mode over to the next (a sign-out and sign-in as someone else).
  useEffect(() => { setMode(null); }, [session?.userId]);
  useEffect(() => {
    if (!isCustomer) return;
    let cancelled = false;
    api.myProfile().then((p) => { if (!cancelled) setMode(p.mode); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [isCustomer, session?.userId, view.name]);
  const hasAccount = isCustomer && mode === 'SECURE';

  // ACCOUNT_SECURE_ONLY: an account route refused this customer because they
  // are public. Whatever screen asked, the answer is the deals, with the reason.
  useEffect(() => {
    setAccountSecureOnlyHandler(() => {
      setMode('PUBLIC');
      setView({ name: 'deals' });
      toastRef.current.error(t('modes.accountSecureOnly'));
    });
    return () => setAccountSecureOnlyHandler(null);
  }, [t]);

  const { theme, toggle } = useTheme();
  const { i18n } = useTranslation();
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const profileMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!profileMenuOpen) return;
    const onClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      // A modal opened FROM this menu is portaled to document.body, so it is
      // never `contains`ed by the menu — without this, clicking inside it
      // counted as clicking outside, closed the menu, and unmounted the modal
      // mid-click. The language switcher's selection never fired.
      if (target?.closest?.('[data-portal-layer]')) return;
      if (profileMenuRef.current && !profileMenuRef.current.contains(e.target as Node)) {
        setProfileMenuOpen(false);
      }
    };
    const onEscape = (e: KeyboardEvent) => { if (e.key === 'Escape') setProfileMenuOpen(false); };
    document.addEventListener('mousedown', onClickOutside);
    document.addEventListener('keydown', onEscape);
    return () => {
      document.removeEventListener('mousedown', onClickOutside);
      document.removeEventListener('keydown', onEscape);
    };
  }, [profileMenuOpen]);

  type NavName = Exclude<View['name'], 'deal'>;
  type NavItem = { name: NavName; labelKey: string; icon: typeof LayoutDashboard; show: boolean; count?: number };
  const allNavItems: NavItem[] = [
    { name: 'dashboard', labelKey: 'nav.dashboard', icon: LayoutDashboard, show: isOperator },
    { name: 'deals', labelKey: 'nav.deals', icon: FileText, show: true },
    { name: 'approvals', labelKey: 'nav.approvals', icon: GitPullRequest, show: isOperator && !isCustodian, count: navCounts.approvals },
    { name: 'disputes', labelKey: 'nav.disputes', icon: AlertTriangle, show: isOperator, count: navCounts.disputes },
    // SettlX's operator carries inspection orders to Outspection by hand (Inspections.tsx).
    { name: 'inspections', labelKey: 'nav.inspections', icon: ClipboardCheck, show: isSettlxOperator, count: navCounts.inspections },
    { name: 'lending', labelKey: 'lending.nav', icon: HandCoins, show: isSettlxOperator },
    { name: 'treasury', labelKey: 'nav.treasury', icon: Landmark, show: isOperator },
    { name: 'bankTransfers', labelKey: 'nav.bankTransfers', icon: Building2, show: isOperator },
    // A partner bank's operators act on their bank's wires here; SettlX reads every bank's.
    { name: 'bankDesk', labelKey: 'nav.bankDesk', icon: Banknote, show: isOperator },
    { name: 'templates', labelKey: 'nav.templates', icon: FileEdit, show: isSettlxOperator },
    { name: 'admin', labelKey: 'nav.admin', icon: Users, show: isSettlxOperator },
    { name: 'wallet', labelKey: 'nav.wallet', icon: WalletIcon, show: hasAccount },
    // The SecureX walkthrough deals between secure users only: a public
    // customer would only be refused (MODE_MISMATCH), so it is not offered.
    { name: 'securex', labelKey: 'nav.securex', icon: ShieldCheck, show: !isCustomer || hasAccount },
    { name: 'vault', labelKey: 'nav.vault', icon: KeyRound, show: isCustomer },
    // Verification comes before trading in the product's own order — create an
    // account, verify, then deal — so it is a primary nav item, not something
    // buried in settings that a party finds only after being refused.
    { name: 'verification', labelKey: 'nav.verification', icon: ShieldCheck, show: isCustomer },
    { name: 'kyc', labelKey: 'nav.kyc', icon: ShieldCheck, show: isOperator, count: isCustodian ? undefined : navCounts.kyc },
    { name: 'howto', labelKey: 'nav.howto', icon: BookOpen, show: true },
  ];
  const navItems = allNavItems.filter((i) => i.show);

  const isActive = (n: NavName) => n === view.name || (n === 'deals' && view.name === 'deal');
  const goTo = (n: NavName) => setView({ name: n } as View);

  const navBtnCls = (active: boolean, collapsed: boolean) =>
    `flex items-center rounded-xl text-sm font-medium font-sans transition-all duration-200 w-full text-left ${
      collapsed ? 'justify-center px-0 py-2.5' : 'gap-3 px-3 py-2.5'
    } ${
      active ? 'text-gold bg-gold/10' : 'text-cream-dim hover:text-cream hover:bg-ink-700/60'
    }`;

  const initials = (session?.email ?? '?').slice(0, 2).toUpperCase();

  const SidebarContent = ({ onNavigate, collapsed: c = false }: {
    onNavigate?: () => void; collapsed?: boolean;
  }) => (
    <>
      <div>
        <div className={`flex items-center gap-2.5 px-2 py-1.5 ${c ? 'justify-center' : ''}`}>
          <Logomark size={28} />
          {!c && (
            <div className="min-w-0">
              <div className="text-lg tracking-wide font-serif leading-tight">Settl<span className="text-gold">X</span></div>
              <div className="text-[10px] text-cream-dim/60 tracking-wide truncate">{t('nav.tagline')}</div>
            </div>
          )}
        </div>
        <nav className="mt-6 flex flex-col gap-1">
          {navItems.map(({ name, labelKey, icon: Icon, count }) => (
            <button key={name} onClick={() => { goTo(name); onNavigate?.(); }}
              className={`relative ${navBtnCls(isActive(name), c)}`}
              title={c ? t(labelKey) : undefined}>
              <Icon size={16} className="shrink-0" />
              {!c && <span className="truncate flex-1">{t(labelKey)}</span>}
              {!!count && (
                c ? (
                  <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-gold ring-2 ring-ink-900" />
                ) : (
                  <span className="shrink-0 min-w-[18px] h-[18px] px-1 rounded-full bg-gold text-ink-900 text-[10px] font-semibold flex items-center justify-center">
                    {count > 99 ? '99+' : count}
                  </span>
                )
              )}
            </button>
          ))}
        </nav>
      </div>

      <div className="space-y-3">
        {!c && (
          <div className="bg-ink-800/60 border border-ink-600/50 rounded-2xl p-4 text-xs">
            <div className="flex items-center gap-2 text-gold mb-1.5">
              <ShieldCheck size={14} className="shrink-0" />
              <span className="font-medium font-sans">{t('nav.securityTitle')}</span>
            </div>
            <p className="text-cream-dim/80 leading-relaxed">{t('nav.securityBody')}</p>
          </div>
        )}

        <div className="relative" ref={profileMenuRef}>
          <button onClick={() => setProfileMenuOpen((o) => !o)}
            className={`flex items-center gap-2.5 w-full px-1 py-1.5 rounded-xl hover:bg-ink-700/60 transition-colors ${c ? 'justify-center' : ''}`}
            aria-label={t('nav.options')}>
            <span className="w-9 h-9 rounded-full bg-gold/10 border border-gold/30 text-gold flex items-center justify-center text-xs font-semibold shrink-0">
              {initials}
            </span>
            {!c && (
              <>
                <span className="flex-1 min-w-0 text-left">
                  <span className="block text-xs text-cream truncate">{session?.email}</span>
                  <span className="block text-[10px] text-cream-dim/60 truncate">{badge}</span>
                </span>
                <MoreVertical size={15} className="text-cream-dim/60 shrink-0" />
              </>
            )}
          </button>

          {profileMenuOpen && (
            <div className={`absolute bottom-full mb-2 w-60 bg-ink-800 border border-ink-600 rounded-xl shadow-lg p-2 space-y-1 z-40 ${c ? 'left-0' : 'left-0 right-0'}`}>
              <div className="flex items-center justify-between px-2 py-1.5">
                <LangSwitch value={i18n.language} onChange={(code) => {
                  i18n.changeLanguage(code);
                  localStorage.setItem('settlx-lang', code);
                }} />
                <button onClick={toggle} className="icon-btn"
                  title={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}
                  aria-label={theme === 'dark' ? t('nav.switchLight') : t('nav.switchDark')}>
                  {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
                </button>
              </div>
              {isCustomer && !isController && (
                <button onClick={() => { goTo('profile'); setProfileMenuOpen(false); onNavigate?.(); }}
                  className="flex items-center gap-2 w-full px-2 py-1.5 rounded-lg text-sm text-cream-dim hover:text-cream hover:bg-ink-700/60 transition-colors">
                  <BankIcon size={15} />{t('nav.profile')}
                </button>
              )}
              <button onClick={() => { goTo('security'); setProfileMenuOpen(false); onNavigate?.(); }}
                className="flex items-center gap-2 w-full px-2 py-1.5 rounded-lg text-sm text-cream-dim hover:text-cream hover:bg-ink-700/60 transition-colors">
                <ShieldCheck size={15} />{t('nav.security')}
              </button>
              <button onClick={logout}
                className="flex items-center gap-2 w-full px-2 py-1.5 rounded-lg text-sm text-cream-dim hover:text-cream hover:bg-ink-700/60 transition-colors">
                <LogOut size={15} />{t('nav.signOut')}
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );

  /**
   * THE TWO BLOCKING SCREENS SIT BELOW EVERY HOOK, DELIBERATELY.
   *
   * The password one used to return from the top of this component, above
   * `useTranslation`, `useState` and three `useEffect`s. That is a
   * conditional hook call: when the condition flips, React renders a
   * different number of hooks than it did last time and throws. It survived
   * only because that screen reloads the page on success, which hides the
   * transition -- and nothing would have hidden the passkey one, which can
   * flip on any refused request mid-session.
   */

  /**
   * The deployment requires operators to sign in with a passkey, and this
   * session did not.
   *
   * Every operator route answers 403, so drawing the shell around that would
   * show a product whose every tile fails. There is nothing to fill in here,
   * only a session to replace, so the screen is one sentence and one button.
   */
  if (webauthnRequired) {
    return (
      <div className="min-h-screen p-5 md:p-8">
        <div className="panel p-6 space-y-3" style={{ maxWidth: 520, margin: '8vh auto' }}>
          <h1 className="text-cream text-xl font-semibold">{t('auth.passkeyRequiredTitle')}</h1>
          <p className="text-cream-dim text-sm">{t('auth.passkeyRequiredBody')}</p>
          <button className="btn-gold" onClick={logout}>{t('auth.passkeyRequiredAction')}</button>
        </div>
      </div>
    );
  }

  /**
   * A temporary password gets ONE screen, and not inside the app shell.
   *
   * The server refuses every other route with 428, so rendering the sidebar
   * and the dashboard around this form would show an operator a product
   * whose every tile errors. Replacing the shell entirely matches what the
   * API will actually do.
   */
  if (session?.pwdTemp) {
    return (
      <div className="min-h-screen p-5 md:p-8">
        <Suspense fallback={<AppShellSkeleton />}>
          <ChangePassword forced />
        </Suspense>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-ink-900 text-cream font-sans md:flex">
      {/* --- Sidebar (desktop) --- */}
      <aside className={`hidden md:flex relative shrink-0 min-h-screen sticky top-0 self-start bg-ink-900 border-r border-ink-600 flex-col justify-between p-4 transition-[width] duration-200 ${collapsed ? 'w-20' : 'w-64'}`}>
        <SidebarContent collapsed={collapsed} />
        <button
          onClick={() => setCollapsed((v) => !v)}
          className="absolute top-8 -right-3.5 w-7 h-7 rounded-full bg-ink-800 border border-ink-600 text-cream-dim
                     flex items-center justify-center z-10 active:scale-90
                     hover:border-gold/60 hover:text-gold
                     shadow-[0_2px_8px_rgb(0,0,0,0.35)] hover:shadow-[0_2px_10px_rgb(0,0,0,0.4),0_0_0_3px_rgb(var(--c-gold)/0.14)]
                     transition-[transform,color,border-color,box-shadow] duration-200"
          title={collapsed ? t('nav.expand') : t('nav.collapse')}
          aria-label={collapsed ? t('nav.expand') : t('nav.collapse')}>
          <ChevronLeft size={15} strokeWidth={2.25} className={`transition-transform duration-300 ease-out ${collapsed ? 'rotate-180' : ''}`} />
        </button>
      </aside>

      {/* --- Mobile top bar --- */}
      <header className="md:hidden sticky top-0 z-30 border-b border-ink-600 bg-ink-900/80 backdrop-blur-md px-4 py-3.5 flex items-center justify-between">
        <span className="flex items-center gap-2.5">
          <Logomark size={26} />
          <span className="text-lg tracking-wide font-serif">Settl<span className="text-gold">X</span></span>
        </span>
        <button onClick={() => setMobileOpen((o) => !o)} className="icon-btn" aria-label={t('nav.menu')}>
          {mobileOpen ? <X size={20} /> : <Menu size={20} />}
        </button>
      </header>

      {/* --- Mobile drawer --- */}
      {mobileOpen && (
        <div className="md:hidden fixed inset-0 z-40 flex">
          <div className="absolute inset-0 bg-black/50" onClick={() => setMobileOpen(false)} />
          <aside className="relative w-72 max-w-[85vw] min-h-screen bg-ink-900 border-r border-ink-600 flex flex-col justify-between p-4 overflow-y-auto">
            <SidebarContent onNavigate={() => setMobileOpen(false)} />
          </aside>
        </div>
      )}

      <div className="flex-1 min-w-0">
        <main className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-10 py-6 sm:py-10">
          {view.name === 'dashboard' && isOperator && (
            <Dashboard onNavigate={(n) => setView({ name: n } as View)} />
          )}
          {view.name === 'deals' && (
            <Deals
              onOpen={(id) => setView({ name: 'deal', id })}
              onVerify={() => setView({ name: 'verification' })}
              onGo={(screen) => setView({ name: screen } as View)}
            />
          )}
          {view.name === 'deal' && <DealDetail key={view.id} id={view.id} onBack={() => setView({ name: 'deals' })} onProfile={() => setView({ name: 'profile' })} onOpenDeal={(dealId) => setView({ name: 'deal', id: dealId })} />}
          {view.name === 'approvals' && isOperator && !isCustodian && <Approvals onOpen={(id) => setView({ name: 'deal', id })} />}
          {view.name === 'disputes' && isOperator && <Disputes onOpen={(id) => setView({ name: 'deal', id })} />}
          {view.name === 'treasury' && isOperator && <Treasury />}
          {view.name === 'bankTransfers' && isOperator && <BankTransfers />}
          {view.name === 'bankDesk' && isOperator && <BankDesk />}
          {view.name === 'wallet' && hasAccount && <Wallet />}
          {view.name === 'profile' && isCustomer && !isController && <BankAccounts />}
          {view.name === 'verification' && isCustomer && <Verification />}
          {view.name === 'kyc' && isOperator && <KycQueue readOnly={isCustodian} />}
          {view.name === 'inspections' && isSettlxOperator && <Inspections onOpenDeal={(id) => setView({ name: 'deal', id })} />}
          {view.name === 'lending' && isSettlxOperator && <Lending onOpenDeal={(id) => setView({ name: 'deal', id })} />}
          {view.name === 'templates' && isSettlxOperator && <Templates />}
          {view.name === 'admin' && isSettlxOperator && <Admin />}
          {view.name === 'securex' && <SecurexSettlement />}
          {view.name === 'vault' && isCustomer && <VaultPanel userId={session?.userId ?? ''} />}
          {view.name === 'howto' && (
            <Suspense fallback={<div className="space-y-4 max-w-4xl"><Skeleton className="h-7 w-48" /><div className="panel p-6"><Skeleton className="h-4 w-full" /></div></div>}>
              <HowTo
                go={(screen) => setView({ name: screen } as View)}
                // Security is reached from the account menu rather than the nav,
                // but every signed-in user can open it.
                reachable={new Set([...navItems.map((i) => i.name), 'security'])}
              />
            </Suspense>
          )}
          {view.name === 'security' && (
            <Suspense fallback={<div className="space-y-4 max-w-2xl"><Skeleton className="h-7 w-32" /><div className="panel p-6"><Skeleton className="h-4 w-full" /></div></div>}>
              <Security />
            </Suspense>
          )}
        </main>
      </div>
      <AssistantChat />
    </div>
  );
}

function Gate() {
  const { session, loading } = useSession();
  if (isRegisterPath(window.location.pathname)) return <Register />;
  if (loading) return <AppShellSkeleton />;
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
