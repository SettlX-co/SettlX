import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { Deal, Contact, InviteRole } from './api';
import { useSession } from './session';
import { useTranslation } from 'react-i18next';
import { StatusPill, dealStateTone, dealStateLabel } from './components/StatusPill';
import { dealProgressRatio } from './components/DealTimeline';
import { X, Search, Inbox, Wand2, FileText, Plus, Bell } from 'lucide-react';
import { Modal } from './components/Modal';
import { PageHeader } from './components/PageHeader';
import { CreateDealModal } from './components/CreateDealModal';
import { SelectModal } from './components/SelectModal';
import { fmtAmount } from './format';
import { useOnboarding } from './useOnboarding';
import { usePolling } from './usePolling';
import { FirstSteps, type FirstStepsScreen } from './FirstSteps';
import { InspectionInbox } from './components/InspectionInbox';
import { DevLink, WaitingInvitesPanel } from './components/WaitingInvites';
import { inviteRefusal, looksLikeEmail } from './invite-refusal';

const DEAL_STATES = [
  'DRAFT', 'PROPOSED', 'ACCEPTED', 'ACTIVE', 'COMPLETED', 'CANCELLED', 'DISPUTED', 'REFUNDED', 'RELEASED',
];
const PAGE_SIZE = 20;
const NO_PROGRESS_STATES = new Set(['CANCELLED', 'DISPUTED', 'REFUNDED']);

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="label block mb-1.5">{label}</span>
      {children}
    </label>
  );
}

export function Deals({ onOpen, onVerify, onGo }: {
  onOpen: (id: string) => void;
  onVerify?: () => void;
  /** Opens another screen of the app -- used by the first-steps checklist. */
  onGo?: (screen: FirstStepsScreen | 'profile') => void;
}) {
  const { session } = useSession();
  const { t } = useTranslation();
  const isBuyer = session?.role === 'CUSTOMER' && session?.party === 'BUYER';
  const isSeller = session?.role === 'CUSTOMER' && session?.party === 'SELLER';

  // Search/filter/page are restored from sessionStorage on mount — App.tsx
  // fully unmounts this component when a deal is opened, so without this an
  // operator filtering on "ACTIVE" loses that filter every time they open a
  // deal and come back.
  const FILTER_KEY = 'settlx.deals.filters';
  const initialFilters = (() => {
    try {
      const raw = sessionStorage.getItem(FILTER_KEY);
      return raw ? JSON.parse(raw) as { q: string; stateFilter: string; offset: number; sort?: '' | 'buyer' | 'seller' } : null;
    } catch { return null; }
  })();

  const [deals, setDeals] = useState<Deal[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(initialFilters?.offset ?? 0);
  const [q, setQ] = useState(initialFilters?.q ?? '');
  const [stateFilter, setStateFilter] = useState(initialFilters?.stateFilter ?? '');
  // Operators: newest first (default), or by buyer or seller name, A to Z.
  const isOperator = session?.role === 'OPERATOR';
  const [sort, setSort] = useState<'' | 'buyer' | 'seller'>(initialFilters?.sort ?? '');
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  // The server refuses deal creation without an approved KYC, so the UI asks
  // first. Sending a buyer through the whole form only to be rejected on submit
  // is the version of this that wastes their time.
  const [kycStatus, setKycStatus] = useState<string | null>(null);
  useEffect(() => {
    if (!isBuyer) return;
    api.kycMe().then((k: any) => setKycStatus(k?.status ?? 'NONE')).catch(() => setKycStatus(null));
  }, [isBuyer]);
  const kycBlocks = isBuyer && kycStatus !== null && kycStatus !== 'APPROVED';

  // "Duplicate this deal" on DealDetail can't reach into Deals.tsx directly —
  // it stashes the fields to prefill here, then navigates back. Read once on
  // mount and clear immediately so a plain "New deal" afterwards starts blank.
  const DUPLICATE_KEY = 'settlx.deals.duplicateFrom';
  const [duplicatePrefill, setDuplicatePrefill] = useState<any>(undefined);
  useEffect(() => {
    const raw = sessionStorage.getItem(DUPLICATE_KEY);
    if (!raw) return;
    sessionStorage.removeItem(DUPLICATE_KEY);
    try {
      setDuplicatePrefill(JSON.parse(raw));
      setShowCreate(true);
    } catch { /* ignore malformed stash */ }
  }, []);

  const load = () =>
    api.listDeals({ q: q || undefined, state: stateFilter || undefined, offset, limit: PAGE_SIZE, sort: (isOperator && sort) || undefined })
      .then((r) => { setDeals(r.items); setTotal(r.total); })
      .catch(() => {})
      .finally(() => setListLoading(false));
  const loadContacts = () => api.contacts().then(setContacts).catch(() => {});
  useEffect(() => { load(); }, [offset, stateFilter, sort]);
  useEffect(() => { loadContacts(); }, []);
  // Silent — load() never flips listLoading back to true, so this can't
  // flash the skeleton mid-session, only quietly refresh counts/states.
  usePolling(load, 30_000);
  useEffect(() => {
    sessionStorage.setItem(FILTER_KEY, JSON.stringify({ q, stateFilter, offset, sort }));
  }, [q, stateFilter, offset, sort]);
  // debounce free-text search — reset to page 1 and reload after the user pauses
  // typing. Skipped on the very first run: q there is a restored filter, not a
  // fresh keystroke, and resetting offset would throw away a restored page.
  const qMounted = useRef(false);
  useEffect(() => {
    if (!qMounted.current) { qMounted.current = true; return; }
    const timer = setTimeout(() => { setOffset(0); load(); }, 300);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const sellers = contacts.filter((c) => c.role === 'SELLER' || c.role === 'BOTH');
  const nameFor = (userId: string) => contacts.find((c) => c.userId === userId)?.name;

  // --- first-run onboarding banner — buyer and seller get different copy,
  // since "hit New deal" means nothing to a seller who only ever receives them ---
  const onboardingKey = session?.userId ? `settlx.onboarding.deals.${session.userId}` : null;
  const { show: showOnboarding, dismiss: dismissOnboarding } = useOnboarding(onboardingKey);

  // Whether this user has ANY deal, counted without the screen's filters.
  // `total` below follows the search box, so a newcomer who searched and
  // got nothing would otherwise see 'first deal' as undone, and a veteran
  // filtering to an empty state would see it reappear.
  const [hasAnyDeal, setHasAnyDeal] = useState(false);
  useEffect(() => {
    api.listDeals({ offset: 0, limit: 1 }).then((r) => setHasAnyDeal(r.total > 0)).catch(() => {});
  }, []);
  // The old first-run tip says 'hit New deal', which a newcomer cannot do yet.
  // While the checklist is up it holds the tip back; once setup is done the
  // checklist goes and the tip is the right next thing to say.
  const [firstStepsVisible, setFirstStepsVisible] = useState(false);

  // Whether SettlX made me a trader, read from my profile (the engine decides
  // who may invite a buyer; this only decides what to offer).
  const isCustomer = session?.role === 'CUSTOMER';
  const [trader, setTrader] = useState(false);
  useEffect(() => {
    if (!isCustomer) return;
    api.myProfile().then((p) => setTrader(!!p.trader)).catch(() => setTrader(false));
  }, [isCustomer]);

  // --- invite a counterparty by email — opened from inside CreateDealModal's
  // picker (a seller, or a trader's supplier), resolving with the new seller's
  // id once the flow completes (or null if cancelled), or by a trader from the
  // waiting invitations (an end buyer, who has no deal to be picked into) ---
  const [showInvite, setShowInvite] = useState(false);
  const [inviteForm, setInviteForm] = useState({ name: '', email: '' });
  const [inviteRole, setInviteRole] = useState<InviteRole>('SELLER');
  const [inviteProductTypes, setInviteProductTypes] = useState<string[] | undefined>(undefined);
  const [inviteDone, setInviteDone] = useState<{ userId: string; email: string; role: InviteRole; emailQueued: boolean; devLink?: string } | null>(null);
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteErr, setInviteErr] = useState('');
  const inviteResolveRef = useRef<((id: string | null) => void) | null>(null);

  const startInvite = (role: InviteRole, productTypes?: string[], prefill?: { email: string }) => {
    setInviteDone(null);
    setInviteErr('');
    setInviteForm({ name: '', email: prefill?.email ?? '' });
    setInviteRole(role);
    setInviteProductTypes(productTypes);
    setShowInvite(true);
  };
  const openInviteFlow = (productTypes?: string[], prefill?: { email: string }) =>
    new Promise<string | null>((resolve) => {
      inviteResolveRef.current = resolve;
      startInvite('SELLER', productTypes, prefill);
    });
  const openBuyerInvite = () => { inviteResolveRef.current = null; startInvite('BUYER'); };

  const closeInvite = (id: string | null) => {
    setShowInvite(false);
    inviteResolveRef.current?.(id);
    inviteResolveRef.current = null;
  };

  const sendInvite = async () => {
    setInviteErr(''); setInviteBusy(true);
    const role: InviteRole = trader ? inviteRole : 'SELLER';
    try {
      const r = await api.inviteCounterparty({
        name: inviteForm.name.trim(), email: inviteForm.email.trim(), role,
        ...(role === 'SELLER' && inviteProductTypes ? { productTypes: inviteProductTypes } : {}),
      });
      await loadContacts();
      setInviteDone({ userId: r.userId, email: r.email, role, emailQueued: r.emailQueued, devLink: r.devLink });
    } catch (e: any) {
      setInviteErr(inviteRefusal(e, t) ?? e.message);
    } finally {
      setInviteBusy(false);
    }
  };
  // Only a seller (a supplier) is picked into the deal being written; an end
  // buyer is not a seller of anything I buy.
  const finishInvite = () => closeInvite(inviteDone && inviteDone.role === 'SELLER' ? inviteDone.userId : null);

  const openCreate = () => {
    if (kycBlocks) {
      // Not an error state — it is the next step. Say what to do, and take them
      // there rather than leaving them to find the page.
      onVerify?.();
      return;
    }
    dismissOnboarding();
    setShowCreate(true);
  };
  const onDealCreated = (id: string) => {
    setShowCreate(false);
    load();
    onOpen(id);
  };

  // --- "what's next" hint per card, scoped to the current user's role ---
  const pastRefundDeadline = (d: Deal) => !!d.refundDeadline && new Date(d.refundDeadline) < new Date();
  const nextActionHint = (d: Deal): string | null => {
    switch (d.state) {
      case 'DRAFT':
        return isBuyer ? t('deals.hint.draftIncomplete') : null;
      case 'PROPOSED':
        return isSeller ? t('deals.hint.awaitingYourResponse') : isBuyer ? t('deals.hint.awaitingSeller') : null;
      case 'ACCEPTED':
        // A public crypto deal is funded on its own chain; a public fiat one by bank wire (its page shows the wire).
        if (d.privacy === 'PUBLIC' && d.rail === 'CRYPTO') return isBuyer ? t('deals.hint.fundOnChain') : t('deals.hint.awaitingFundingOnChain');
        if (d.privacy === 'PUBLIC' && d.rail === 'FIAT' && d.settlementChain === 'securex') return isBuyer ? t('deals.hint.payByWire') : t('deals.hint.awaitingWire');
        if (d.privacy === 'PUBLIC') return t('modes.refusal.PUBLIC_FUNDING_NOT_READY');
        if (isBuyer && d.rail === 'FIAT' && !!d.escrowContractId) return t('deals.hint.awaitingWireFunding');
        return t('deals.hint.awaitingActivation');
      case 'ACTIVE':
        if (isBuyer && pastRefundDeadline(d)) return t('deals.hint.claimRefund');
        return t('deals.hint.inProgress');
      case 'DISPUTED':
        return t('deals.hint.disputed');
      default:
        return null;
    }
  };

  // --- cards the current user actually needs to act on — pulled to the
  // front of the grid and given a stronger visual treatment, instead of
  // making someone scan the whole list to notice one draft or pending
  // response buried among a dozen already-settled deals. ---
  const needsAction = (d: Deal): boolean => {
    if (isBuyer) {
      if (d.state === 'DRAFT') return true;
      if (d.state === 'ACCEPTED' && d.privacy !== 'PUBLIC' && d.rail === 'FIAT' && !!d.escrowContractId) return true;
      if (d.state === 'ACTIVE' && pastRefundDeadline(d)) return true;
    }
    if (isSeller && d.state === 'PROPOSED') return true;
    return false;
  };

  return (
    <div>
      <PageHeader
        title={t('deals.title')}
        subtitle={isBuyer ? `${t('deals.youAreBuyer')} · ${session?.email}` : undefined}
        action={isBuyer && (
          <button onClick={openCreate} className="btn-gold text-sm inline-flex items-center gap-1.5">
            <Plus size={15} />{t('deals.newDeal')}
          </button>
        )}
      />

      {(isBuyer || isSeller) && session?.userId && onGo && (
        <FirstSteps
          userId={session.userId}
          isBuyer={isBuyer}
          kycStatus={kycStatus}
          hasDeals={hasAnyDeal || total > 0}
          go={onGo}
          onVisible={setFirstStepsVisible}
        />
      )}

      {(isBuyer || isSeller) && <InspectionInbox onOpen={onOpen} />}

      {isCustomer && (
        <WaitingInvitesPanel contacts={contacts} onResent={loadContacts} onInviteBuyer={trader ? openBuyerInvite : undefined} />
      )}

      {(isBuyer || isSeller) && showOnboarding && !firstStepsVisible && (
        <section className="panel p-5 border-gold/30 relative mb-6">
          <button onClick={dismissOnboarding} aria-label={t('common.close')}
            className="icon-btn absolute top-3 right-3"><X size={14} /></button>
          <div className="flex items-start gap-3 pr-8">
            <span className="w-9 h-9 rounded-full bg-gold/10 border border-gold/30 flex items-center justify-center shrink-0 text-gold">
              <Wand2 size={16} />
            </span>
            <div>
              <h3 className="text-cream font-medium">{t(isBuyer ? 'deals.onboardingTitle' : 'deals.onboardingTitleSeller')}</h3>
              <p className="text-cream-dim text-sm mt-1">{t(isBuyer ? 'deals.onboardingBody' : 'deals.onboardingBodySeller')}</p>
            </div>
          </div>
        </section>
      )}

      <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="relative">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-cream-dim/50 pointer-events-none" />
          <input className="field text-sm !pl-8 !pr-8" placeholder={t('deals.searchPlaceholder')}
            value={q} onChange={(e) => setQ(e.target.value)} />
          {q && (
            <button onClick={() => setQ('')} aria-label={t('common.close')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-cream-dim/50 hover:text-cream transition-colors">
              <X size={14} />
            </button>
          )}
        </div>
        <div className="w-44">
          <SelectModal value={stateFilter}
            options={[{ value: '', label: t('deals.allStates') }, ...DEAL_STATES.map((s) => ({ value: s, label: s }))]}
            placeholder={t('deals.allStates')} title={t('deals.filterByState')}
            onChange={(v) => { setStateFilter(v); setOffset(0); }} />
        </div>
        {isOperator && (
          <div className="w-48">
            <SelectModal value={sort}
              options={[
                { value: '', label: t('deals.sortNewest') },
                { value: 'buyer', label: t('deals.sortBuyer') },
                { value: 'seller', label: t('deals.sortSeller') },
              ]}
              placeholder={t('deals.sortNewest')} title={t('deals.sortBy')}
              onChange={(v) => { setSort(v as '' | 'buyer' | 'seller'); setOffset(0); }} />
          </div>
        )}
      </div>

      {/* Dashboard grid — one card per deal: reference/status up top, progress,
          counterparty + amount, and a "what's next" hint for the current role. */}
      {listLoading && deals.length === 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
          {Array.from({ length: 6 }).map((_, i) => <div key={i} className="panel-flat h-40 animate-pulse" />)}
        </div>
      ) : deals.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-16 text-cream-dim/60">
          <Inbox size={28} strokeWidth={1.5} />
          <span>{t('deals.noDeals')}</span>
          {isBuyer && (
            <button onClick={openCreate} className="btn-gold text-sm inline-flex items-center gap-1.5 mt-1">
              <Plus size={15} />{t('deals.newDeal')}
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
          {/* Deals needing me float up -- except when an operator sorted by party, where the order is the point. */}
          {(isOperator && sort ? deals : [...deals].sort((a, b) => Number(needsAction(b)) - Number(needsAction(a)))).map((d) => {
            const counterpartId = isBuyer ? d.sellerId : isSeller ? d.buyerId : null;
            const counterpart = counterpartId ? nameFor(counterpartId) : null;
            const hint = nextActionHint(d);
            const actionable = needsAction(d);
            return (
              <button key={d.id} onClick={() => onOpen(d.id)}
                className={`relative flex flex-col gap-3 p-5 text-left rounded-2xl transition-all duration-200 ${
                  actionable
                    ? 'bg-gold/[0.06] border-2 border-gold/50 hover:border-gold/70'
                    : 'bg-ink-900/40 border border-ink-600/60 hover:border-gold/30 hover:shadow-md'
                }`}
                style={actionable ? { boxShadow: 'var(--shadow-gold)' } : undefined}>
                {actionable && (
                  <span className="absolute -top-2 -right-2 w-5 h-5 rounded-full bg-gold text-ink-900 flex items-center justify-center">
                    <Bell size={11} strokeWidth={2.5} />
                  </span>
                )}
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-9 h-9 rounded-full bg-gold/10 text-gold flex items-center justify-center shrink-0">
                      <FileText size={15} />
                    </span>
                    <div className="min-w-0">
                      <div className="font-mono text-xs text-cream-dim truncate">{d.reference}</div>
                      {counterpart && <div className="text-cream text-sm truncate">{counterpart}</div>}
                      {isOperator && (d.buyerName || d.sellerName) && (
                        <div className="text-cream text-sm truncate" title={`${d.buyerName ?? '—'} → ${d.sellerName ?? '—'}`}>
                          <span className={sort === 'buyer' ? 'text-gold' : ''}>{d.buyerName ?? '—'}</span>
                          <span className="text-cream-dim"> → </span>
                          <span className={sort === 'seller' ? 'text-gold' : ''}>{d.sellerName ?? '—'}</span>
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <StatusPill label={dealStateLabel(t, d.state)} tone={dealStateTone(d.state)} />
                    {d.privacy === 'SECURE' && <StatusPill label={t('modes.mode.SECURE')} tone="gold" />}
                  </div>
                </div>

                {!NO_PROGRESS_STATES.has(d.state) && (
                  <div className="h-1.5 w-full rounded-full bg-ink-600 overflow-hidden">
                    <div className="h-full bg-gold transition-all duration-500" style={{ width: `${dealProgressRatio(d) * 100}%` }} />
                  </div>
                )}

                <div className="flex items-end justify-between gap-2 mt-auto">
                  <div>
                    <div className="text-xl font-bold text-cream">{fmtAmount(d.totalAmount, d.fundingCurrency)} <span className="text-sm font-normal text-cream-dim">{d.fundingCurrency}</span></div>
                    <div className="text-cream-dim/70 text-xs">{d.fundingCurrency}→{d.payoutCurrency}</div>
                  </div>
                  {hint && (
                    actionable ? (
                      <span className="inline-flex items-center gap-1 bg-gold text-ink-900 text-xs font-semibold rounded-full px-2.5 py-1 shrink-0 whitespace-nowrap">
                        {hint}
                      </span>
                    ) : (
                      <span className="text-gold text-xs text-right max-w-[55%]">{hint}</span>
                    )
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {total > 0 && (
        <div className="flex items-center justify-between mt-6 text-xs text-cream-dim/70">
          <span>{t('deals.pageSummary', { from: offset + 1, to: Math.min(offset + PAGE_SIZE, total), total })}</span>
          <div className="flex gap-3">
            <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              className="text-gold hover:text-gold-soft disabled:opacity-30 disabled:pointer-events-none transition-colors">
              {t('deals.prevPage')}
            </button>
            <button disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}
              className="text-gold hover:text-gold-soft disabled:opacity-30 disabled:pointer-events-none transition-colors">
              {t('deals.nextPage')}
            </button>
          </div>
        </div>
      )}

      {showCreate && (
        <CreateDealModal
          sellers={sellers}
          buyerEmail={session?.email}
          initial={duplicatePrefill}
          onClose={() => { setShowCreate(false); setDuplicatePrefill(undefined); }}
          onCreated={onDealCreated}
          onInviteSeller={openInviteFlow}
          onVerify={onVerify}
          onProfile={onGo ? () => onGo('profile') : undefined}
        />
      )}

      {showInvite && (
        <Modal onClose={() => (inviteDone ? finishInvite() : closeInvite(null))}>
          <h3 className="text-xl pr-6">{trader ? t('invite.titleCounterparty') : t('invite.titleSeller')}</h3>
          {!inviteDone ? (
            <>
              <p className="text-cream-dim text-sm">{t('invite.modalHint')}</p>
              {trader && (
                // A trader buys from a supplier and sells to an end buyer: the
                // choice is named by what the trader does with them.
                <div role="radiogroup" aria-label={t('invite.roleQuestion')} className="space-y-1.5">
                  <span className="label block">{t('invite.roleQuestion')}</span>
                  {(['SELLER', 'BUYER'] as const).map((r) => (
                    <label key={r} className="flex items-center gap-2 text-sm cursor-pointer">
                      <input type="radio" name="invite-role" checked={inviteRole === r} onChange={() => setInviteRole(r)} />
                      <span>{r === 'SELLER' ? t('invite.asSupplier') : t('invite.asEndBuyer')}</span>
                    </label>
                  ))}
                </div>
              )}
              {(!trader || inviteRole === 'SELLER') && inviteProductTypes && inviteProductTypes.length > 0 && (
                <p className="text-gold text-xs">{t('deals.inviteCategoryHint', { category: t(`deals.product.${inviteProductTypes[0]}`) })}</p>
              )}
              <Field label={t('deals.inviteName')}>
                <input className="field" value={inviteForm.name} required autoFocus
                  onChange={(e) => setInviteForm({ ...inviteForm, name: e.target.value })} />
              </Field>
              <Field label={t('deals.inviteEmail')}>
                <input className="field" type="email" value={inviteForm.email}
                  onChange={(e) => setInviteForm({ ...inviteForm, email: e.target.value })} />
              </Field>

              {inviteErr && <p className="text-red-600 dark:text-red-400 text-sm">{inviteErr}</p>}

              <div className="flex gap-3">
                <button onClick={sendInvite}
                  disabled={inviteBusy || !inviteForm.name.trim() || !looksLikeEmail(inviteForm.email)}
                  className="btn-gold">{inviteBusy ? t('invite.sending') : t('invite.send')}</button>
                <button onClick={() => closeInvite(null)} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
              </div>
            </>
          ) : (
            <div className="space-y-3">
              {/* Never "share this link": the invitee gets it by email, now or with the deal. */}
              <p className="text-emerald-700 dark:text-emerald-300 text-sm">
                {inviteDone.emailQueued
                  ? t('invite.emailedNow', { email: inviteDone.email })
                  : t('invite.emailedWithDeal', { email: inviteDone.email })}
              </p>
              {inviteDone.role === 'BUYER' && <p className="text-cream-dim text-sm">{t('invite.endBuyerNext')}</p>}
              {inviteDone.devLink && <DevLink link={inviteDone.devLink} />}
              <button onClick={finishInvite} className="btn-gold">{t('common.done')}</button>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
