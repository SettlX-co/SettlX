import { ensureReturnPermit, signedBody, signRider, previewRider, securexRefusal } from './securex-sign';
import { RiderMismatchError, shortAddress, showDecimal, showUnits } from './rider-check';
import type { RiderSummary } from './rider-check';
import { useEffect, useState } from 'react';
import type { ComponentType } from 'react';
import { api, COUNTRIES } from './api';
import type { Deal, Milestone, DealDocument, Contact, Mission, GeneratedDocument, OfficialDocType, Amendment, MyProfile, DealInspections, B2bSaleView } from './api';
import { modeRefusal } from './mode-refusal';
import type { ModeRefusal } from './mode-refusal';
import { VerifiedAccountPicker, walletFormatOk, walletProblem } from './components/RailDetails';
import { useSession } from './session';
import { useTranslation } from 'react-i18next';
import {
  StatusPill, dealStateTone, milestoneStateTone, missionStatusTone, amendmentStatusTone,
  dealStateLabel, milestoneStateLabel, missionStatusLabel, amendmentStatusLabel,
} from './components/StatusPill';
import { DealTimeline } from './components/DealTimeline';
import { InspectionsSection } from './components/InspectionsSection';
import { TopUpPanel } from './components/TopUpPanel';
import { inspectionRefusal } from './inspection-refusal';
import { FinancingPanel } from './components/FinancingPanel';
import { loanRefusal, stalePermitForOperator } from './loan-ui';
import { Tabs } from './components/Tabs';
import type { TabItem } from './components/Tabs';
import { useToast } from './toast';
import {
  ArrowLeft, ArrowRight, ArrowUpRight, ArrowDownLeft, CheckCircle2, XCircle, Loader2,
  Coins, Package, ArrowLeftRight, Link2, Clock, Scale, Truck,
  ShieldCheck, ShieldAlert, ChevronDown, ChevronUp, GitCommitHorizontal,
  AlertTriangle, UserCheck, UserX, Users, Camera, ClipboardList, Wallet as WalletIcon,
  KeyRound, FileText, FileCheck2, FileEdit, History, CopyPlus,
} from 'lucide-react';

// One icon per ledger-row type (see deal.repository.ts::listTransactions for
// the full set) — purely visual grouping, the color stays the brand's gold
// like every other card icon circle in the app (Deals.tsx), not a per-type
// color, so a new transaction type never needs a color decision to render.
const TX_ICON: Record<string, ComponentType<{ size?: number; className?: string }>> = {
  FINALISE: ShieldCheck,
  RELEASE: ArrowUpRight,
  MILESTONE_RELEASE: ArrowUpRight,
  CONTROLLER_PAYMENT: ClipboardList,
  REFUND: ArrowDownLeft,
  BUFFER_REFUND: ArrowDownLeft,
};
import { DealHeaderSkeleton, Spinner } from './components/Loading';
import { ConfirmDialog, Modal } from './components/Modal';
import { B2bSalePanel } from './components/B2bSalePanel';
import { B2bPurchasePanel } from './components/B2bPurchasePanel';
import { PurchaseAcceptModal } from './components/PurchaseAcceptModal';
import { b2bRefusal } from './mode-refusal';
import { canResignRider } from './b2b-sale-actions';
import { SelectModal } from './components/SelectModal';
import { fmtAmount, fmtMoney } from './format';
import { btcTranches, fmtBtc, isPositive } from './btc';
import { uncountedTotal } from './btc-funding';
import { isBtcDeal } from './btc-deal';
import { TestNetworkNotice } from './components/TestNetworkNotice';
import { RailsPanel } from './RailsPanel';
import { PublicDealPanel } from './PublicDealPanel';
import { PublicFiatPanel } from './PublicFiatPanel';
import { ComplianceRecord } from './ComplianceRecord';
import { usePolling } from './usePolling';
import { railLabel } from './rail-names';
import { ResendInvite } from './components/WaitingInvites';

type Approval = { approver: string; at: string; rationale?: string };
type Proposal = {
  kind: 'RELEASE' | 'REFUND' | 'FINALISE';
  status: 'NONE' | 'PROPOSED' | 'EXECUTED' | 'CANCELLED';
  approvals: Approval[];
  threshold: number;
  signaturesCollected: number;
  txHash?: string;
};

/**
 * Who is expected to approve each kind of proposal.
 *
 * Not one fixed pair any more: Banque Delubac custodies fiat and no longer
 * votes, so RELEASE and FINALISE are SettlX plus the buyer. REFUND still takes
 * Delubac, because letting the buyer approve the return of their own escrowed
 * funds would let buyer and platform claw money back from a seller who has
 * delivered, with the seller holding no vote.
 */
const EXPECTED_APPROVERS: Record<'RELEASE' | 'REFUND' | 'FINALISE', readonly string[]> = {
  // 2-of-3 between the parties to the trade. Any two move funds: buyer and
  // seller can settle without SettlX, and SettlX unlocks a stalled deal.
  RELEASE: ['BUYER', 'SELLER', 'SETTLX'],
  REFUND: ['BUYER', 'SELLER', 'SETTLX'],
  // Finalise commits the BUYER's money — it deploys the escrow and mints the
  // invoice into it — so seller plus SettlX must not be able to do it.
  FINALISE: ['BUYER', 'SETTLX'],
};

/**
 * A back-to-back sale still linked to its purchase, as its trader sees it: accepting it takes the trader's signature
 * over the supplier's carve-out (server: B2B_RIDER_SIGNATURE_REQUIRED). Only the trader's view carries `b2b`; the end
 * buyer never gets the purchase amounts (spec 2026-11-26 D19).
 */
function saleToApprove(deal: Deal): B2bSaleView | null {
  return deal.backToBack && deal.b2b?.side === 'SALE' && deal.b2b.linkState === 'LINKED' ? (deal.b2b as B2bSaleView) : null;
}

/** The sale's purchase amounts as the page shows them, which the carve-out table must equal (rider-check.ts). */
const purchaseShown = (sale: B2bSaleView | null) => (sale?.margins ?? []).map((m) => ({ seq: m.seq, purchase: m.purchase }));

/**
 * Chips to show: who is expected, plus anyone who actually signed and is not on
 * that list. Proposals raised before Delubac lost its vote carry a real DELUBAC
 * approval, and hiding it would misreport history — the signature happened.
 */
function approverChips(kind: 'RELEASE' | 'REFUND' | 'FINALISE', signed: Set<string>): string[] {
  const expected = EXPECTED_APPROVERS[kind];
  return [...expected, ...[...signed].filter((a) => !expected.includes(a))];
}
const MILESTONE_REQUIRED = new Set<OfficialDocType>(['DELIVERY_NOTE', 'PACKING_LIST']);

function emptyDocModal(docType: OfficialDocType, milestoneSeq = '') {
  return {
    docType, milestoneSeq, hsCode: '', logisticsDetails: '',
    originCountry: '', tradeAgreement: '',
    insurer: '', policyNumber: '', insuredValue: '', coverageType: '',
    amendmentId: '',
  };
}

const AUDIT_ICON: Record<string, ComponentType<{ size?: number; className?: string }>> = {
  STATE_TRANSITION: GitCommitHorizontal,
  MILESTONE_DISPUTED: AlertTriangle,
  CONTROLLER_ASSIGNED: UserCheck,
  CONTROLLER_REASSIGNED: Users,
  CONTROLLER_POOL_EXHAUSTED: Users,
  MISSION_ACCEPTED: UserCheck,
  MISSION_DECLINED: UserX,
  CONTROL_PHOTO_ANCHORED: Camera,
  CONTROL_REPORT_SUBMITTED: ClipboardList,
  CONTROLLER_PAID: WalletIcon,
  SIGNING_KEY_REGISTERED: KeyRound,
  LC_DOCUMENT_PRESENTED: FileText,
  DOCUMENT_ANCHORED: FileText,
  OFFICIAL_DOCUMENT_GENERATED: FileCheck2,
  AMENDMENT_PROPOSED: FileEdit,
  AMENDMENT_ACCEPTED: FileCheck2,
  AMENDMENT_REJECTED: XCircle,
};

function auditEventDetail(eventType: string, payload: any): string {
  if (!payload || typeof payload !== 'object') return '';
  switch (eventType) {
    case 'STATE_TRANSITION': return `${payload.from} → ${payload.to}`;
    case 'MILESTONE_DISPUTED': return `#${payload.seq} ${payload.title ?? ''}`.trim();
    case 'MISSION_DECLINED': return payload.reason ?? '';
    case 'CONTROL_REPORT_SUBMITTED':
    case 'CONTROL_PHOTO_ANCHORED': return payload.missionId ? `mission ${String(payload.missionId).slice(0, 8)}` : '';
    case 'DOCUMENT_ANCHORED': return payload.filename ?? '';
    case 'OFFICIAL_DOCUMENT_GENERATED': return payload.docType ?? '';
    case 'AMENDMENT_PROPOSED':
    case 'AMENDMENT_ACCEPTED':
    case 'AMENDMENT_REJECTED': return payload.description ?? '';
    default: return '';
  }
}

function auditEventLabel(eventType: string): string {
  return eventType.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

export function DealDetail({ id, onBack, onProfile, onOpenDeal }: {
  id: string; onBack: () => void;
  /** Opens the profile, where bank accounts are added and their verification shows. */
  onProfile?: () => void;
  /** Opens another deal: a sale's purchase, a purchase's sale (b2b/). */
  onOpenDeal?: (id: string) => void;
}) {
  const { session } = useSession();
  const { t, i18n } = useTranslation();
  const toast = useToast();

  const [deal, setDeal] = useState<Deal | null>(null);
  const isOperator = session?.role === 'OPERATOR';
  // A customer's side of THIS deal: a trader is buyer on a purchase and seller on its sale (b2b/), so the
  // session's one party is only the guess while the deal loads.
  const myUserId = session?.role === 'CUSTOMER' ? session.userId : undefined;
  const sideOf = deal && myUserId ? (deal.buyerId === myUserId ? 'BUYER' : deal.sellerId === myUserId ? 'SELLER' : null) : undefined;
  const isBuyer = session?.role === 'CUSTOMER' && (sideOf === undefined ? session?.party === 'BUYER' : sideOf === 'BUYER');
  const isSeller = session?.role === 'CUSTOMER' && (sideOf === undefined ? session?.party === 'SELLER' : sideOf === 'SELLER');
  const isInspector = session?.role === 'CUSTOMER' && session?.party === 'INSPECTOR';
  // The approval identity this session casts. The escrow is 2-of-3 between the
  // buyer, the seller and SettlX, and approvals are counted per identity — so
  // this string IS the vote.
  const me = isOperator ? session?.institution : (isBuyer ? 'BUYER' : isSeller ? 'SELLER' : undefined);
  // Banque Delubac is the fiat custodian: it holds no key in the escrow and
  // approves nothing. Every write from it is refused by the server, so showing
  // it a control would be showing it a guaranteed 403 dressed as authority.
  const isCustodian = isOperator && session?.institution === 'DELUBAC';
  const canApprove = (isOperator && !isCustodian) || isBuyer || isSeller;
  const canApproveSettlement = canApprove;
  const [missions, setMissions] = useState<Mission[]>([]);
  // The deal's inspected milestones and their orders (components/InspectionsSection.tsx).
  const [inspections, setInspections] = useState<DealInspections | null>(null);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [docs, setDocs] = useState<DealDocument[]>([]);
  const [docUploadBusy, setDocUploadBusy] = useState(false);
  const [genDocs, setGenDocs] = useState<GeneratedDocument[]>([]);
  const [genBusy, setGenBusy] = useState<OfficialDocType | ''>('');
  const [genErr, setGenErr] = useState('');
  const [docModal, setDocModal] = useState<{
    docType: OfficialDocType; milestoneSeq: string; hsCode: string; logisticsDetails: string;
    originCountry: string; tradeAgreement: string;
    insurer: string; policyNumber: string; insuredValue: string; coverageType: string;
    amendmentId: string;
  } | null>(null);
  const [amendments, setAmendments] = useState<Amendment[]>([]);
  const [amendBusy, setAmendBusy] = useState('');
  const [amendErr, setAmendErr] = useState('');
  const [amendDraft, setAmendDraft] = useState('');
  // per-milestone dispute drafts: the reason textarea (buyer) and the
  // arbitration rationale textarea (operator, attached to the resolution).
  const [disputeDrafts, setDisputeDrafts] = useState<Record<number, string>>({});
  const [resolutionDrafts, setResolutionDrafts] = useState<Record<number, string>>({});
  const [disputingSeq, setDisputingSeq] = useState<number | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  // milestone-scoped proposals, keyed by milestone seq
  const [msProps, setMsProps] = useState<Record<number, Proposal>>({});
  const [log, setLog] = useState<Array<{ label: string; ok: boolean; detail: string; tx?: string }>>([]);
  const [busy, setBusy] = useState('');
  // The seller accepting a public deal says where they are paid first: a
  // verified account in the deal's currency, or a wallet on its chain.
  const [acceptOpen, setAcceptOpen] = useState(false);
  const [purchaseAcceptOpen, setPurchaseAcceptOpen] = useState(false);
  const [forwardDoc, setForwardDoc] = useState<DealDocument | null>(null);
  const [forwardBusy, setForwardBusy] = useState(false);
  const [acceptProfile, setAcceptProfile] = useState<MyProfile | null>(null);
  const [acceptProfileFailed, setAcceptProfileFailed] = useState(false);
  const [acceptAccountId, setAcceptAccountId] = useState('');
  const [acceptWallet, setAcceptWallet] = useState('');
  const [acceptBusy, setAcceptBusy] = useState(false);
  const [acceptRefusal, setAcceptRefusal] = useState<ModeRefusal | null>(null);
  const [acceptErr, setAcceptErr] = useState('');
  // A back-to-back sale: the carve-out as the trader will sign it, fetched and checked when the dialog opens.
  const [riderPreview, setRiderPreview] = useState<RiderSummary | null>(null);
  const [riderPreviewErr, setRiderPreviewErr] = useState('');
  // An accepted sale whose carve-out signature no longer matches (the funding says so): the trader signs it again.
  const [resignOpen, setResignOpen] = useState(false);
  const [resignBusy, setResignBusy] = useState(false);
  const [resignErr, setResignErr] = useState('');
  // The buyer calling off a deal that is not funded yet, after a confirmation.
  const [cancelOpen, setCancelOpen] = useState(false);
  // On a deal in BTC: what of the buyer's bitcoin a cancellation does not give back; null while that is not known.
  const [uncounted, setUncounted] = useState<string | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelErr, setCancelErr] = useState('');
  const [audit, setAudit] = useState<{
    chainIntact: boolean; count: number;
    events: Array<{ eventType: string; actor: string; payload: any; thisHash: string; createdAt: string }>;
  } | null>(null);
  const [auditOpen, setAuditOpen] = useState(false);
  const [refundStatus, setRefundStatus] = useState<{ deadline: string | null; pastDeadline: boolean } | null>(null);
  const [txs, setTxs] = useState<Array<{ type: string; label: string; amount?: string; currency?: string; txHash: string; at: string }>>([]);
  const [release, setRelease] = useState<Proposal | null>(null);
  const [refund, setRefund] = useState<Proposal | null>(null);
  const [finalise, setFinalise] = useState<Proposal | null>(null);
  const [activeTab, setActiveTab] = useState<'documents' | 'milestones' | 'governance' | 'history' | 'compliance'>('documents');

  const reload = async () => {
    await api.getDeal(id).then(setDeal).catch(() => {});
    const ms = await api.getMilestones(id).catch(() => []);
    setMilestones(ms);
    await api.getDocuments(id).then(setDocs).catch(() => {});
    await api.listGeneratedDocuments(id).then(setGenDocs).catch(() => {});
    await api.listAmendments(id).then(setAmendments).catch(() => {});
    await api.contacts().then(setContacts).catch(() => {});
    await api.dealMissions(id).then(setMissions).catch(() => {});
    await api.dealInspections(id).then(setInspections).catch(() => setInspections(null));
    await api.listTransactions(id).then(setTxs).catch(() => {});
    await api.proposal(id, 'RELEASE').then(setRelease).catch(() => {});
    await api.proposal(id, 'REFUND').then(setRefund).catch(() => {});
    await api.proposal(id, 'FINALISE').then(setFinalise).catch(() => {});
    await api.refundDeadlineStatus(id).then(setRefundStatus).catch(() => {});
    await refreshAudit();
    // Signature progress per milestone, for anyone who can cast one of the two
    // approvals — the buyer included, now that it holds the second seat.
    // Gated on isOperator, a buyer saw no progress and was offered "propose" on
    // a milestone SettlX had already proposed, which 409s.
    if ((isOperator || isBuyer) && ms.length) {
      const entries = await Promise.all(
        ms.map(async (m) => {
          const p = await api.milestoneProposal(id, m.seq).catch(() => null);
          return [m.seq, p] as const;
        }),
      );
      const map: Record<number, Proposal> = {};
      for (const [seq, p] of entries) if (p) map[seq] = p;
      setMsProps(map);
    }
  };
  useEffect(() => { reload(); }, [id]);
  // Same reasoning as Deals.tsx: no websocket, so this is what notices a
  // counterparty accepting, a controller submitting, or a co-signature
  // landing while this page is just sitting open.
  usePolling(reload, 30_000);
  useEffect(() => {
    if (deal?.reference) document.title = `${deal.reference} — SettlX`;
    return () => { document.title = 'SettlX'; };
  }, [deal?.reference]);

  const run = async (label: string, fn: () => Promise<any>, pick?: (r: any) => { detail: string; tx?: string }) => {
    setBusy(label);
    try {
      const r = await fn();
      const p = pick ? pick(r) : { detail: r?.state ?? r?.status ?? 'ok' };
      setLog((l) => [{ label, ok: true, ...p }, ...l]);
      await reload();
    } catch (e: any) {
      // A SettlX operator whose co-sign met a stale buyer permit is told it is the buyer's to approve again.
      setLog((l) => [{ label, ok: false, detail: (isOperator && label.startsWith('co-sign finalise') ? stalePermitForOperator(e, t) : null)
        ?? modeRefusal(e, t, 'accept', deal?.chain)?.text ?? loanRefusal(e, t) ?? inspectionRefusal(e, t) ?? securexRefusal(e) ?? e.message }, ...l]);
    } finally {
      setBusy('');
    }
  };

  // Cancelling before funding. On a public crypto deal the server first wants
  // the buyer's refund permit if they have a deal address (what they
  // deposited is refunded to their wallet): signed with the key vault, then
  // the cancel is sent again.
  const confirmCancel = async () => {
    setCancelBusy(true); setCancelErr('');
    try {
      let r: Deal;
      try { r = await api.cancelDeal(id); }
      catch (e: any) {
        if (e?.body?.code !== 'REFUND_PERMIT_REQUIRED') throw e;
        await ensureReturnPermit(id);
        r = await api.cancelDeal(id);
      }
      setLog((l) => [{ label: 'cancel deal', ok: true, detail: r.state }, ...l]);
      setCancelOpen(false);
      await reload();
    } catch (e: any) {
      setCancelErr(e?.body?.code === 'DEAL_NOT_CANCELLABLE' ? t('dealDetail.cancel.notCancellable')
        : modeRefusal(e, t, 'accept', deal?.chain)?.text ?? inspectionRefusal(e, t) ?? securexRefusal(e) ?? e.message);
    } finally {
      setCancelBusy(false);
    }
  };

  // Accepting a private deal is one click, as before. A public one first asks
  // where the seller is paid, so the profile (their accounts) is read now.
  const openAccept = () => {
    setAcceptOpen(true); setAcceptRefusal(null); setAcceptErr(''); setAcceptProfileFailed(false); setAcceptProfile(null);
    setAcceptAccountId(''); setAcceptWallet('');
    api.myProfile().then(setAcceptProfile).catch(() => setAcceptProfileFailed(true));
  };
  // What the trader will sign, read before they are asked to: the payee and the total, so they can compare the address
  // with SettlX's published collection address. Nothing is signed here; the accept button waits for it.
  const loadRiderPreview = async () => {
    const sale = deal ? saleToApprove(deal) : null;
    setRiderPreview(null); setRiderPreviewErr('');
    if (!deal || !sale) return;
    try {
      setRiderPreview(await previewRider(deal, purchaseShown(sale)));
    } catch (e: any) {
      setRiderPreviewErr(e instanceof RiderMismatchError ? t('b2b.sale.rider.mismatch') : securexRefusal(e) ?? e.message);
    }
  };
  useEffect(() => { if (acceptOpen || resignOpen) void loadRiderPreview(); }, [acceptOpen, resignOpen]); // eslint-disable-line react-hooks/exhaustive-deps
  // The same carve-out, fetched and checked in this browser exactly as at acceptance (signRider), replacing the one kept.
  const submitResign = async () => {
    const sale = deal ? saleToApprove(deal) : null;
    if (!deal || !sale) return;
    setResignBusy(true); setResignErr('');
    try {
      const riderSignature = await signRider(deal, purchaseShown(sale), riderPreview ?? undefined);
      await api.resignRider(id, riderSignature);
      toast.success(t('b2b.sale.rider.resigned'));
      setResignOpen(false);
      await reload();
    } catch (e: any) {
      setResignErr(e instanceof RiderMismatchError ? t('b2b.sale.rider.mismatch') : b2bRefusal(e, t) ?? securexRefusal(e) ?? e.message);
    } finally {
      setResignBusy(false);
    }
  };
  const submitAccept = async () => {
    if (!deal) return;
    setAcceptBusy(true); setAcceptRefusal(null); setAcceptErr('');
    try {
      const signed = await signedBody(deal, 'SELLER', 'activate');
      // A back-to-back sale: the trader approves the supplier's share of each tranche, paid by the escrow to SettlX.
      // The amounts compared are the purchase amounts shown on this page (a null `margins` means no table matches).
      const sale = saleToApprove(deal);
      const riderSignature = sale ? await signRider(deal, purchaseShown(sale), riderPreview ?? undefined) : undefined;
      const r = await api.acceptDeal(id, {
        ...signed,
        ...(riderSignature ? { riderSignature } : {}),
        // Only a public deal says where the seller is paid; a private sale accepted here is signing its carve-out.
        ...(deal.privacy !== 'PUBLIC' ? {} : deal.rail === 'FIAT' ? { sellerBankAccountId: acceptAccountId } : { sellerPayoutWallet: acceptWallet.trim() }),
      });
      setLog((l) => [{ label: 'accept deal', ok: true, detail: r.state }, ...l]);
      setAcceptOpen(false);
      await reload();
    } catch (e: any) {
      const r = modeRefusal(e, t, 'accept', deal.chain);
      // A linked sale's own refusals (its purchase not accepted yet, the trader's return permit) are back-to-back words.
      if (r) setAcceptRefusal(r);
      else if (e instanceof RiderMismatchError) setAcceptErr(t('b2b.sale.rider.mismatch'));
      else setAcceptErr(b2bRefusal(e, t) ?? inspectionRefusal(e, t) ?? securexRefusal(e) ?? e.message);
    } finally {
      setAcceptBusy(false);
    }
  };

  const refreshAudit = async () => {
    const a = await api.audit(id).catch(() => null);
    if (a) setAudit({ chainIntact: a.chainIntact, count: a.count, events: a.events });
  };

  const generateDoc = async (docType: OfficialDocType, extra?: {
    milestoneSeq?: number; hsCode?: string; logisticsDetails?: string;
    originCountry?: string; tradeAgreement?: string;
    insurer?: string; policyNumber?: string; insuredValue?: string; coverageType?: string;
    amendmentId?: string;
  }) => {
    setGenBusy(docType); setGenErr('');
    try {
      await api.generateDocument(id, docType, i18n.language === 'fr' ? 'fr' : 'en', extra);
      await api.listGeneratedDocuments(id).then(setGenDocs);
      setDocModal(null);
    } catch (e: any) {
      setGenErr(e.message);
    } finally {
      setGenBusy('');
    }
  };

  const proposeAmendment = async () => {
    if (!amendDraft.trim()) return;
    setAmendBusy('propose'); setAmendErr('');
    try {
      await api.proposeAmendment(id, amendDraft.trim());
      setAmendDraft('');
      await api.listAmendments(id).then(setAmendments);
    } catch (e: any) { setAmendErr(e.message); }
    finally { setAmendBusy(''); }
  };
  const respondAmendment = async (amendmentId: string, accept: boolean) => {
    setAmendBusy(amendmentId); setAmendErr('');
    try {
      await (accept ? api.acceptAmendment(id, amendmentId) : api.rejectAmendment(id, amendmentId));
      await api.listAmendments(id).then(setAmendments);
    } catch (e: any) { setAmendErr(e.message); }
    finally { setAmendBusy(''); }
  };

  // Supporting documents: hashed client-side, only the filename + sha256 are
  // anchored — no state gate on the backend, so this stays available for as
  // long as the deal exists (this is the "add details once the seller has
  // accepted" path for anything beyond the fixed terms/milestones).
  const onSupportingDocs = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setDocUploadBusy(true);
    try {
      for (const f of Array.from(files)) {
        const buf = await f.arrayBuffer();
        const digest = await crypto.subtle.digest('SHA-256', buf);
        const sha256 = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
        await api.addDocument(id, { filename: f.name, sha256 });
      }
      await api.getDocuments(id).then(setDocs);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setDocUploadBusy(false);
    }
  };

  if (!deal) return <DealHeaderSkeleton />;

  // Erased: there is nothing left to show, and that is the whole page.
  if (deal.erasedAt) {
    return (
      <div className="space-y-6">
        <button className="text-gold hover:text-gold-soft text-sm" onClick={onBack}>← {t('common.back')}</button>
        <section className="panel p-6">
          <h2 className="text-xl">{t('dealDetail.erasedTitle')}</h2>
          <p className="text-cream-dim text-sm mt-2">{t('dealDetail.erasedBody', { date: new Date(deal.erasedAt).toLocaleString() })}</p>
        </section>
      </div>
    );
  }

  const cross = deal.fundingCurrency !== deal.payoutCurrency;
  // In BTC every figure is worked out and shown by its digits (btc.ts); any other deal's stay as they were.
  const btc = isBtcDeal(deal);
  const money = (v: string) => fmtAmount(v, deal.fundingCurrency);
  const tranches = btc ? btcTranches(deal.totalAmount, milestones) : null;
  const trancheText = (m: Milestone) => tranches?.get(m.seq) ?? fmtMoney(((m.pct / 100) * Number(deal.totalAmount)).toFixed(2));
  const state = deal.state;

  // --- contact name resolution ---
  const nameFor = (userId?: string) =>
    contacts.find((c) => c.userId === userId)?.name ?? userId?.slice(0, 8) ?? '—';
  const countryLabel = (code?: string) =>
    code ? (COUNTRIES.find((c) => c.code === code)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? code) : '—';
  // Buyer is the logged-in user and may not be in contacts; fall back to session.
  const applicantName = isBuyer
    ? (session?.displayName ?? session?.email ?? nameFor(deal.buyerId))
    : nameFor(deal.buyerId);
  const beneficiaryName = nameFor(deal.sellerId);
  // The other party, when I am one: the one an invitation of mine would be waiting for.
  const invitedId = session?.userId === deal.buyerId ? deal.sellerId : session?.userId === deal.sellerId ? deal.buyerId : null;

  const buyerCanSubmit = isBuyer && state === 'DRAFT';
  const sellerCanRespond = isSeller && state === 'PROPOSED';
  // The seller accepts only once every inspected milestone has its site and window (server: INSPECTION_SITE_REQUIRED).
  const sitesMissing = !!inspections?.milestones.some((m) => m.siteMissing);
  // A purchase has no escrow, funding, finalise or refund of its own (the server refuses them: B2B_PURCHASE_MANAGED).
  const purchase = deal.b2bRole === 'PURCHASE';
  const riderSale = saleToApprove(deal);
  const operatorCanFinalise = canApproveSettlement && state === 'ACCEPTED' && !purchase;
  const active = state === 'ACTIVE';
  const buyerCanClaimTimelock = isBuyer && active && !purchase && !!refundStatus?.pastDeadline;
  // Nothing is in the escrow before activation: the buyer may still call the deal off.
  const buyerCanCancel = isBuyer && (state === 'DRAFT' || state === 'PROPOSED' || state === 'ACCEPTED');
  // A public crypto deal is funded and paid out on its own chain, from its
  // own deposit (PublicDealPanel); a public fiat deal by bank wire, through
  // the bank holding its currency (PublicFiatPanel). A public deal this
  // deployment cannot settle on SecureX is not funded yet.
  const publicCrypto = deal.privacy === 'PUBLIC' && deal.rail === 'CRYPTO' && deal.settlementChain === 'securex';
  const publicFiat = deal.privacy === 'PUBLIC' && deal.rail === 'FIAT' && deal.settlementChain === 'securex';
  const publicFundingComing = deal.privacy === 'PUBLIC' && state === 'ACCEPTED' && !purchase && !publicCrypto && !publicFiat;
  const buyerFundsOnChain = isBuyer && publicCrypto && state === 'ACCEPTED';
  const buyerPaysByWire = isBuyer && publicFiat && state === 'ACCEPTED';
  const chainName = railLabel(deal.chain ?? '');

  // --- "what's next" banner: one line, always present, telling whoever is
  // looking at the deal exactly where things stand and (if it's their turn)
  // what to do — instead of making them infer it from the raw state pill and
  // a data-dense meta grid. Checked in priority order: an actionable state
  // for the current role always wins over a merely informational one. ---
  type BannerTone = 'action' | 'warn' | 'success' | 'info';
  const banner: { tone: BannerTone; text: string } = (() => {
    if (buyerCanSubmit) return { tone: 'action', text: t('dealDetail.banner.buyerCanSubmit') };
    if (sellerCanRespond) return { tone: 'action', text: t('dealDetail.banner.sellerCanRespond') };
    if (buyerCanClaimTimelock) return { tone: 'warn', text: t('dealDetail.banner.buyerCanClaimTimelock') };
    if (publicFundingComing) return { tone: 'info', text: t('modes.refusal.PUBLIC_FUNDING_NOT_READY') };
    if (buyerPaysByWire) return { tone: 'action', text: t('dealDetail.banner.buyerPaysByWire') };
    if (buyerFundsOnChain) return { tone: 'action', text: t('dealDetail.banner.buyerFundsOnChain', { chain: chainName }) };
    if (operatorCanFinalise) return { tone: 'action', text: t('dealDetail.banner.operatorCanFinalise') };
    if (state === 'DRAFT') return { tone: 'info', text: t('dealDetail.banner.draft') };
    if (state === 'PROPOSED') return { tone: 'info', text: isBuyer ? t('dealDetail.banner.buyerAwaitingSeller') : t('dealDetail.banner.awaitingSeller') };
    if (purchase && (state === 'ACCEPTED' || state === 'ACTIVE' || state === 'DISPUTED')) return { tone: 'info', text: t('b2b.purchase.managed') };
    if (state === 'ACCEPTED') return { tone: 'info', text: isSeller ? t('dealDetail.banner.sellerAwaitingFunding') : t('dealDetail.banner.awaitingActivation') };
    if (state === 'DISPUTED') return { tone: 'warn', text: isOperator ? t('dealDetail.banner.disputedOperator') : t('dealDetail.banner.disputedParty') };
    if (state === 'ACTIVE') return { tone: 'info', text: t('dealDetail.banner.active') };
    if (state === 'COMPLETED' || state === 'RELEASED') return { tone: 'success', text: t('dealDetail.banner.completed') };
    if (state === 'CANCELLED') return { tone: 'info', text: t('dealDetail.banner.cancelled') };
    if (state === 'REFUNDED') return { tone: 'info', text: t('dealDetail.banner.refunded') };
    return { tone: 'info', text: t('dealDetail.banner.default') };
  })();
  const BANNER_CLASS: Record<BannerTone, string> = {
    action: 'border-gold/40 bg-gold/10 text-cream',
    warn: 'border-red-500/40 bg-red-500/10 text-cream',
    success: 'border-emerald-500/40 bg-emerald-500/10 text-cream',
    info: 'border-ink-600 bg-ink-700/30 text-cream-dim',
  };
  const BANNER_ICON: Record<BannerTone, ComponentType<{ size?: number; className?: string }>> = {
    action: ArrowRight, warn: AlertTriangle, success: CheckCircle2, info: Clock,
  };
  const BANNER_ICON_CLASS: Record<BannerTone, string> = {
    action: 'text-gold', warn: 'text-red-600 dark:text-red-400', success: 'text-emerald-600 dark:text-emerald-400', info: 'text-cream-dim',
  };
  const BannerIcon = BANNER_ICON[banner.tone];
  // An accepted back-to-back sale: the trader can sign the supplier's carve-out again (b2b-sale-actions.ts), for when the
  // one given at acceptance no longer matches and the funding refuses the sale until it does.
  const traderCanResign = !!riderSale && canResignRider({ me: isSeller ? 'SELLER' : undefined, dealState: state, linkState: riderSale.linkState });
  const hasBannerAction = buyerCanSubmit || sellerCanRespond || buyerCanClaimTimelock || buyerCanCancel || traderCanResign;
  // A back-to-back sale: what the trader signs with the key vault, the supplier's share of each tranche, in the accept
  // dialog and when signing it again. Only the trader has these figures (deal.b2b); the browser signs no other.
  const riderBlock = riderSale && (
    <div className="rounded border border-ink-600 p-3">
      <span className="label block mb-1">{t('b2b.sale.rider.title')}</span>
      <p className="text-cream-dim text-xs mb-2">{t('b2b.sale.rider.hint')}</p>
      {riderSale.margins ? (
        <ul className="text-sm space-y-0.5">
          {/* Every decimal of the amount that is signed, never rounded (showDecimal prints the server's exact string). */}
          {riderSale.margins.map((m) => (
            <li key={m.seq} className="flex justify-between gap-4">
              <span>{t('b2b.sale.rider.line', { seq: m.seq })}</span>
              <span>{showDecimal(m.purchase)} {deal.fundingCurrency}</span>
            </li>
          ))}
          {riderPreview && (
            <li className="flex justify-between gap-4 font-medium border-t border-ink-600/60 pt-0.5">
              <span>{t('b2b.sale.rider.total')}</span>
              <span>{showUnits(riderPreview.total, riderPreview.decimals)} {deal.fundingCurrency}</span>
            </li>
          )}
        </ul>
      ) : <p className="text-red-600 dark:text-red-400 text-xs">{t('b2b.sale.rider.mismatch')}</p>}
      {riderPreview && (
        <div className="mt-2 text-sm">
          <span className="label block mb-0.5">{t('b2b.sale.rider.payee')}</span>
          <div className="flex items-center gap-2">
            <span className="font-mono" title={riderPreview.payee}>{shortAddress(riderPreview.payee)}</span>
            <button type="button" className="btn text-xs"
              onClick={() => { void navigator.clipboard?.writeText(riderPreview.payee); toast.success(t('common.copied')); }}>
              {t('payModal.copyAddress')}
            </button>
          </div>
          <p className="text-cream-dim text-xs mt-1">{t('b2b.sale.rider.compare')}</p>
        </div>
      )}
      {!riderPreview && riderSale.margins && !riderPreviewErr && (
        <p className="text-cream-dim text-xs mt-2 inline-flex items-center gap-2"><Spinner size={12} />{t('b2b.sale.rider.loading')}</p>
      )}
      {riderPreviewErr && (
        <p className="text-red-600 dark:text-red-400 text-xs mt-2">
          {riderPreviewErr}{' '}
          <button type="button" className="underline" onClick={() => void loadRiderPreview()}>{t('b2b.sale.rider.retry')}</button>
        </p>
      )}
    </div>
  );

  // --- tabbed content below the always-visible header/fund-by-wire zone ---
  const disputedCount = milestones.filter((m) => m.state === 'DISPUTED').length;
  const iSignedProposal = (p: Proposal | null) => !me || !p ? true : (p.approvals ?? []).some((a) => a.approver === me);
  const governanceNeedsMe = canApprove && [finalise, release, refund].some(
    (p) => p?.status === 'PROPOSED' && !iSignedProposal(p),
  );
  // Governance panels only surface when they're actually actionable for the
  // current state, instead of always showing all four (finalise/legacy
  // lifecycle/release/refund) regardless of relevance.
  const showFinaliseGov = canApproveSettlement && (state === 'ACCEPTED' || finalise?.status === 'PROPOSED');
  const showReleaseGov = canApproveSettlement && deal?.settlementChain !== 'securex' && (active || release?.status === 'PROPOSED');
  const showRefundGov = canApprove && (active || state === 'DISPUTED' || refund?.status === 'PROPOSED');
  const tabs: TabItem[] = [
    { key: 'documents', label: t('dealDetail.tabDocuments'), badge: genDocs.length || undefined },
    { key: 'milestones', label: t('dealDetail.tabMilestones'), dot: disputedCount > 0 },
    ...(canApprove && !purchase ? [{ key: 'governance', label: t('dealDetail.tabGovernance'), dot: governanceNeedsMe }] : []),
    { key: 'history', label: t('dealDetail.tabHistory') },
    ...(isOperator && !isCustodian ? [{ key: 'compliance', label: t('compliance.tab') }] : []),
  ];

  // --- per-milestone action handlers (internal labels stay English) ---
  const claim = (m: Milestone) =>
    run(`claim #${m.seq}`, () => api.claimMilestone(id, m.seq), (r) => ({ detail: r.state }));
  const accept = (m: Milestone) =>
    run(`accept #${m.seq}`, () => api.acceptMilestone(id, m.seq), (r) => ({ detail: r.state }));
  const submitDispute = (m: Milestone) => {
    const reason = (disputeDrafts[m.seq] ?? '').trim();
    if (!reason) return;
    return run(`dispute #${m.seq}`, () => api.disputeMilestone(id, m.seq, reason), (r) => ({ detail: r.state }))
      .then(() => { setDisputingSeq(null); setDisputeDrafts((d) => ({ ...d, [m.seq]: '' })); });
  };
  // Arbitration resolution of a DISPUTED milestone: reuses the existing
  // per-milestone RELEASE flow (seller's favor) or the deal-wide REFUND flow
  // (buyer's favor — refunds the escrow's remaining balance, not just this
  // milestone; the contract has no per-milestone refund primitive).
  const resolveRelease = (m: Milestone) =>
    run(`propose release #${m.seq} (${me})`, async () => api.proposeMilestoneRelease(id, m.seq, resolutionDrafts[m.seq], await signedBody(deal, me, `release-${m.seq}`)), (r) => ({
      detail: `${r.signaturesCollected}/${r.threshold} — ${r.status}`,
    }));
  const resolveRefund = (rationale?: string) =>
    run(`propose refund (${me})`, async () => api.proposeRefund(id, rationale, await signedBody(deal, me, 'refund')), (r) => ({
      detail: `${r.signaturesCollected}/${r.threshold} — ${r.status}`,
    }));
  const cosignDealRefund = () =>
    run(`co-sign refund (${me})`, async () => api.cosignRefund(id, undefined, await signedBody(deal, me, 'refund')), (r) => ({
      detail: r.status === 'EXECUTED' ? `EXECUTED · refunded ${money(r.refundedAmount)}` : `${r.signaturesCollected}/${r.threshold}`,
      tx: r.txHash,
    }));
  const proposeMs = (m: Milestone) =>
    run(`propose release #${m.seq} (${me})`, async () => api.proposeMilestoneRelease(id, m.seq, undefined, await signedBody(deal, me, `release-${m.seq}`)), (r) => ({
      detail: `${r.signaturesCollected}/${r.threshold} — ${r.status}`,
    }));
  const cosignMs = (m: Milestone) =>
    run(`co-sign release #${m.seq} (${me})`, async () => api.cosignMilestoneRelease(id, m.seq, undefined, await signedBody(deal, me, `release-${m.seq}`)), (r) => ({
      detail: r.status === 'EXECUTED' ? `EXECUTED · ${r.state}` : `${r.signaturesCollected}/${r.threshold}`,
      tx: r.txHash,
    }));

  // The buyer funds a public crypto deal by approving finalisation once the
  // deposit has arrived: activation and the funding permit as always, and
  // the refund permit (signedBody applies it first, so the server's gate
  // finds the hot wallet already allowed to collect). SettlX co-signs.
  const approveFunding = () => (finalise?.status === 'PROPOSED'
    ? run(`co-sign finalise (${me})`, async () => api.cosignFinalise(id, await signedBody(deal, me, 'finalise')), (r) => ({
      detail: r.status === 'EXECUTED' ? `EXECUTED · ${r.state}` : `${r.signaturesCollected}/${r.threshold}`,
      tx: r.txHash,
    }))
    : run(`propose finalise (${me})`, async () => api.proposeFinalise(id, await signedBody(deal, me, 'finalise')), (r) => ({
      detail: `${r.signaturesCollected}/${r.threshold} — ${r.status}`,
    })));

  // decide which buttons a milestone row shows for the current user
  const rowActions = (m: Milestone) => {
    if (!active) return null;
    const p = msProps[m.seq];
    const signedBy = new Set((p?.approvals ?? []).map((a) => a.approver));
    const iSigned = me ? signedBy.has(me) : false;
    const proposed = p?.status === 'PROPOSED';

    if (m.state === 'PENDING' && (isSeller || isInspector)) {
      return (
        <button disabled={!!busy} className="btn-gold !py-1 !px-3 text-xs" onClick={() => claim(m)}>
          {busy === `claim #${m.seq}` ? <Spinner size={13} /> : t('dealDetail.claimDelivered')}
        </button>
      );
    }
    if (m.state === 'CLAIMED' && isBuyer) {
      if (disputingSeq === m.seq) {
        return (
          <div className="space-y-1.5 max-w-xs">
            <textarea className="field w-full text-xs" rows={2}
              placeholder={t('dealDetail.disputeReasonPlaceholder')}
              value={disputeDrafts[m.seq] ?? ''}
              onChange={(e) => setDisputeDrafts((d) => ({ ...d, [m.seq]: e.target.value }))} />
            <div className="flex gap-2">
              <button disabled={!!busy || !(disputeDrafts[m.seq] ?? '').trim()}
                className="btn !py-1 !px-3 text-xs border-red-500/40 hover:border-red-400 hover:text-red-300"
                onClick={() => submitDispute(m)}>
                {busy === `dispute #${m.seq}` ? <Spinner size={13} /> : t('dealDetail.disputeSubmit')}
              </button>
              <button className="text-cream-dim hover:text-cream text-xs" onClick={() => setDisputingSeq(null)}>
                {t('common.cancel')}
              </button>
            </div>
          </div>
        );
      }
      return (
        <div className="flex gap-2">
          <button disabled={!!busy} className="btn-gold !py-1 !px-3 text-xs" onClick={() => accept(m)}>
            {busy === `accept #${m.seq}` ? <Spinner size={13} /> : t('dealDetail.accept')}
          </button>
          <button disabled={!!busy} className="btn !py-1 !px-3 text-xs border-red-500/40 hover:border-red-400 hover:text-red-300" onClick={() => setDisputingSeq(m.seq)}>
            {t('dealDetail.dispute')}
          </button>
        </div>
      );
    }
    if (m.state === 'CLAIMED' && (isSeller || isInspector)) {
      return <span className="text-cream-dim/60 text-xs">{t('dealDetail.awaitingBuyer')}</span>;
    }
    if (m.state === 'ACCEPTED' && canApproveSettlement && !purchase) {
      if (!proposed) {
        return (
          <button disabled={!!busy || !me} className="btn-gold !py-1 !px-3 text-xs" onClick={() => proposeMs(m)}>
            {busy === `propose release #${m.seq} (${me})` ? <Spinner size={13} /> : t('dealDetail.proposeReleaseAs', { me })}
          </button>
        );
      }
      // proposed — show progress + cosign if I haven't signed
      return (
        <div className="flex items-center gap-2">
          <span className="text-cream-dim/70 text-xs">{(p?.approvals ?? []).length}/{p?.threshold ?? 2}</span>
          {iSigned ? (
            <span className="text-cream-dim/60 text-xs">{t('dealDetail.signedNeedsOther', { me })}</span>
          ) : (
            <button disabled={!!busy} className="btn-gold !py-1 !px-3 text-xs" onClick={() => cosignMs(m)}>
              {busy === `co-sign release #${m.seq} (${me})` ? <Spinner size={13} /> : t('dealDetail.cosignAs', { me })}
            </button>
          )}
        </div>
      );
    }
    // Whoever cannot act on it: the inspector, and Delubac. The seller reaches
    // the branch above now — it holds one of the three escrow seats.
    if (m.state === 'ACCEPTED' && (isInspector || isCustodian)) {
      return <span className="text-cream-dim/60 text-xs">{t('dealDetail.awaitingValidators')}</span>;
    }
    // A purchase is closed by SettlX from its panel (b2b-resolve), never by a release or refund signature here.
    if (m.state === 'DISPUTED' && purchase) {
      return <span className="text-red-700/90 dark:text-red-300/80 text-xs">{m.disputeReason ?? t('dealDetail.disputedResolve')}</span>;
    }
    if (m.state === 'DISPUTED') {
      // Arbitration has two independent tracks — a milestone-scoped RELEASE
      // proposal (`p`, above) and a deal-wide REFUND proposal (`refund`,
      // component state) — and only one is ever open at a time in practice,
      // but each needs its own signature progress: reusing `p`/`proposed` for
      // both meant proposing a refund left this card showing the original
      // "propose" buttons forever, as if the click had done nothing, while
      // the Governance tab correctly showed "1/2, awaiting co-sign" the
      // whole time.
      const refundProposed = refund?.status === 'PROPOSED';
      const refundSignedBy = new Set((refund?.approvals ?? []).map((a) => a.approver));
      const iSignedRefund = me ? refundSignedBy.has(me) : false;
      return (
        <div className="text-xs space-y-1.5 max-w-xs">
          <div className="text-red-700/90 dark:text-red-300/80">
            {t('dealDetail.disputedResolve')}
            {m.disputeReason && <span className="text-cream-dim block mt-0.5">"{m.disputeReason}"</span>}
          </div>
          {canApprove && !proposed && !refundProposed && (
            <div className="space-y-1.5">
              <textarea className="field w-full text-[11px]" rows={2}
                placeholder={t('dealDetail.rationalePlaceholder')}
                value={resolutionDrafts[m.seq] ?? ''}
                onChange={(e) => setResolutionDrafts((d) => ({ ...d, [m.seq]: e.target.value }))} />
              <div className="flex flex-wrap gap-2">
                {canApproveSettlement && (
                  <button disabled={!!busy} className="btn-gold !py-1 !px-2 text-[11px]" onClick={() => resolveRelease(m)}>
                    {busy === `propose release #${m.seq} (${me})` ? <Spinner size={13} /> : t('dealDetail.resolveRelease')}
                  </button>
                )}
                <button disabled={!!busy}
                  className="btn !py-1 !px-2 text-[11px] border-red-500/40 hover:border-red-400 hover:text-red-300"
                  onClick={() => resolveRefund(resolutionDrafts[m.seq])}>
                  {busy === `propose refund (${me})` ? <Spinner size={13} /> : t('dealDetail.resolveRefund')}
                </button>
              </div>
              <p className="text-cream-dim/50 text-[10px]">{t('dealDetail.resolveRefundHint')}</p>
            </div>
          )}
          {canApproveSettlement && proposed && (
            <div className="flex items-center gap-2">
              <span className="text-cream-dim/70">{(p?.approvals ?? []).length}/{p?.threshold ?? 2}</span>
              {iSigned ? (
                <span className="text-cream-dim/60">{t('dealDetail.signedNeedsOther', { me })}</span>
              ) : (
                <button disabled={!!busy} className="btn-gold !py-1 !px-2 text-[11px]" onClick={() => cosignMs(m)}>
                  {t('dealDetail.cosignAs', { me })}
                </button>
              )}
            </div>
          )}
          {canApprove && refundProposed && (
            <div className="flex items-center gap-2">
              <span className="text-cream-dim/70">{(refund?.approvals ?? []).length}/{refund?.threshold ?? 2}</span>
              {iSignedRefund ? (
                <span className="text-cream-dim/60">{t('dealDetail.signedNeedsOther', { me })}</span>
              ) : (
                <button disabled={!!busy} className="btn-gold !py-1 !px-2 text-[11px]" onClick={cosignDealRefund}>
                  {t('dealDetail.cosignAs', { me })}
                </button>
              )}
            </div>
          )}
        </div>
      );
    }
    if (m.state === 'RELEASED' && m.txHash) {
      return (
        <TxLink hash={m.txHash} chain={deal.settlementChain} className="text-gold hover:text-gold-soft text-xs" />
      );
    }
    return null;
  };

  // Stashes this deal's terms for CreateDealModal to pick up once we're back
  // on Deals — cross-component because App.tsx fully unmounts this page
  // before Deals.tsx remounts, so there's no direct prop path between them.
  // Amount is deliberately left out: re-typing it is the one field a repeat
  // order actually changes.
  const duplicateDeal = () => {
    sessionStorage.setItem('settlx.deals.duplicateFrom', JSON.stringify({
      sellerId: deal.sellerId,
      assetDescription: deal.assetDescription ?? '',
      fundingCurrency: deal.fundingCurrency,
      payoutCurrency: deal.payoutCurrency,
      // A public deal's rail carries over; the accounts and wallets do not,
      // they are asked again for the new deal.
      ...(deal.privacy === 'PUBLIC' ? { rail: deal.rail, currency: btc ? undefined : deal.currency ?? undefined, chain: deal.chain ?? undefined } : {}),
      productType: deal.productType ?? 'AGRI',
      destinationPort: deal.destinationPort ?? '',
      lcMode: deal.lcMode ?? false,
      buyerCountry: deal.buyerCountry ?? '',
      governingLawCountry: deal.governingLawCountry ?? '',
      incoterm: deal.incoterm ?? '',
      hsCode: deal.hsCode ?? '',
      originCountry: deal.originCountry ?? '',
      destinationCountry: deal.destinationCountry ?? '',
    }));
    onBack();
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between lc-noprint">
        <button onClick={onBack} className="text-gold hover:text-gold-soft text-sm transition-colors inline-flex items-center gap-1">
          <ArrowLeft size={14} /> {t('deals.title')}
        </button>
        {isBuyer && (
          <button onClick={duplicateDeal} className="btn text-sm inline-flex items-center gap-1.5">
            <CopyPlus size={14} />{t('dealDetail.duplicate')}
          </button>
        )}
      </div>

      <section className="panel p-6 lc-noprint">
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-mono">{deal.reference}</h2>
          <div className="flex items-center gap-2">
            {deal.settlementChain === 'securex' && (
              <span className="text-xs text-cream-dim border border-ink-600 rounded-full px-2.5 py-0.5"
                title={t('dealDetail.securexHint')}>
                {publicCrypto ? t('dealDetail.fundedPaidOn', { chain: chainName })
                  : publicFiat ? t('dealDetail.fundedPaidByWire') : t('dealDetail.securexBadge')}
              </span>
            )}
            {deal.privacy === 'SECURE' && <StatusPill label={t('modes.mode.SECURE')} tone="gold" />}
            {deal.backToBack && <StatusPill label={t('b2b.pill')} tone="steel" />}
            <StatusPill label={dealStateLabel(t, state)} tone={dealStateTone(state)} />
          </div>
        </div>

        {/* --- what's next: the single most important line on this page --- */}
        <div className={`mt-4 rounded-xl border p-4 flex flex-wrap items-center justify-between gap-3 ${BANNER_CLASS[banner.tone]}`}>
          <p className="text-sm flex items-center gap-2 min-w-0">
            <BannerIcon size={16} className={`shrink-0 ${BANNER_ICON_CLASS[banner.tone]}`} />
            <span>{banner.text}</span>
          </p>
          {hasBannerAction && (
            <div className="flex items-center gap-3 shrink-0">
              {buyerCanSubmit && (
                <button disabled={!!busy} className="btn-gold"
                  onClick={() => run('submit to seller', () => api.submitDeal(id), (r) => ({ detail: r.state }))}>
                  {busy === 'submit to seller' ? <Spinner size={13} /> : t('dealDetail.submit')}
                </button>
              )}
              {sellerCanRespond && (
                <>
                  <button disabled={!!busy || sitesMissing} className="btn-gold"
                    title={sitesMissing ? t('inspections.siteMissingAccept') : undefined}
                    onClick={() => purchase ? setPurchaseAcceptOpen(true) : deal.privacy === 'PUBLIC' || riderSale ? openAccept()
                      : run('accept deal', async () => api.acceptDeal(id, await signedBody(deal, 'SELLER', 'activate')), (r) => ({ detail: r.state }))}>
                    {busy === 'accept deal' ? <Spinner size={13} /> : t('dealDetail.acceptDeal')}
                  </button>
                  <button disabled={!!busy} className="btn border-red-500/40 hover:border-red-400 hover:text-red-300"
                    onClick={() => run('reject deal', () => api.rejectDeal(id), (r) => ({ detail: r.state }))}>
                    {busy === 'reject deal' ? <Spinner size={13} /> : t('dealDetail.reject')}
                  </button>
                </>
              )}
              {traderCanResign && (
                <button disabled={!!busy || resignBusy} className="btn"
                  onClick={() => { setResignErr(''); setResignOpen(true); }}>
                  {t('b2b.sale.rider.resign')}
                </button>
              )}
              {buyerCanClaimTimelock && (
                <button disabled={!!busy} className="btn border-red-500/40 hover:border-red-400 hover:text-red-300"
                  onClick={() => run('claim timelock refund', () => api.refundTimelock(id), (r) => ({ detail: r.state, tx: r.txHash }))}>
                  {busy === 'claim timelock refund' ? <Spinner size={13} /> : t('dealDetail.claimTimelockRefund')}
                </button>
              )}
              {buyerCanCancel && (
                <button disabled={!!busy || cancelBusy} className="btn border-red-500/40 hover:border-red-400 hover:text-red-300"
                  onClick={() => {
                    setCancelErr(''); setCancelOpen(true);
                    if (!btc) return;
                    setUncounted(null);
                    api.dealPayouts(id).then((p) => setUncounted(uncountedTotal(p.uncredited))).catch(() => { /* said as not known */ });
                  }}>
                  {t('dealDetail.cancelDeal')}
                </button>
              )}
            </div>
          )}
        </div>

        {sellerCanRespond && sitesMissing && (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-cream-dim">
            <span>{t('inspections.siteMissingAccept')}</span>
            <button className="btn text-sm" onClick={() => setActiveTab('milestones')}>{t('inspections.goToSites')}</button>
          </div>
        )}
        {/* The counterparty I invited has not registered yet: the deal waits for them, and I can resend the email. */}
        {deal.counterpartyInvite && invitedId && (
          <div className="mt-3 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-ink-600/60 p-3 text-sm">
            <span className="text-cream-dim">{t('invite.dealWaiting', { name: nameFor(invitedId) })}</span>
            <ResendInvite userId={invitedId} invite={deal.counterpartyInvite} onResent={reload} compact />
          </div>
        )}
        <div className="mt-5">
          <DealTimeline deal={deal} />
        </div>
        <div className="hr-gold !mx-0 !my-5" />
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
          <Meta icon={Coins} label={t('dealDetail.invoice')} value={`${money(deal.totalAmount)} ${deal.fundingCurrency}`} />
          <Meta icon={Coins} label={t('dealDetail.fee')} value={deal.feeAmount != null ? `${money(deal.feeAmount)} ${deal.fundingCurrency}` : '—'} />
          {Number(deal.b2bFeeBps ?? 0) > 0 && (
            <Meta icon={Coins} label={t('b2b.feeLine')} value={`${fmtMoney(deal.b2bFeeAmount ?? '0')} ${deal.fundingCurrency}`} />
          )}
          <Meta icon={Coins} label={t('dealDetail.buffer')}
            value={deal.bufferAmount != null
              ? `${money(deal.bufferAmount)} ${deal.fundingCurrency}${isPositive(deal.bufferUsed ?? '0') ? ` (${t('dealDetail.bufferUsed', { amount: money(deal.bufferUsed!) })})` : ''}`
              : '—'} />
          <Meta icon={Package} label={t('dealDetail.asset')} value={deal.assetDescription ?? '—'} />
          <Meta icon={ArrowLeftRight} label={t('dealDetail.fx')} value={cross ? `${deal.fundingCurrency}→${deal.payoutCurrency}` : t('dealDetail.sameCcy')} />
          <Meta icon={Link2} label={t('dealDetail.escrow')} value={deal.escrowContractId ?? '—'} mono />
          <Meta icon={Clock} label={t('dealDetail.refundBy')} value={deal.refundDeadline ? new Date(deal.refundDeadline).toLocaleDateString() : '—'} />
          <Meta icon={Scale} label={t('dealDetail.governingLaw')} value={countryLabel(deal.governingLawCountry)} />
          <Meta icon={Truck} label={t('dealDetail.incoterm')} value={deal.incoterm ?? '—'} />
        </div>
      </section>

      {publicFiat && (me === 'BUYER' || me === 'SELLER' || isOperator) && (
        <PublicFiatPanel deal={deal} me={me === 'BUYER' || me === 'SELLER' ? me : null} finalise={finalise} busy={busy}
          onApprove={approveFunding} onProfile={onProfile} />
      )}
      {deal.settlementChain === 'securex' && !publicFiat && !purchase && (me === 'BUYER' || me === 'SELLER') && (publicCrypto
        ? <PublicDealPanel deal={deal} me={me} finalise={finalise} busy={busy} onApprove={approveFunding} />
        : <RailsPanel deal={deal} me={me} />)}

      {/* No loan, back-to-back purchase or fund top-up on a deal in BTC: the server refuses them (CURRENCY_NOT_SUPPORTED). */}
      {deal.settlementChain === 'securex' && deal.rail !== 'FIAT' && !btc
        && ((isOperator && session?.institution === 'SETTLX') || (!!session?.userId && deal.buyerId === session.userId)) && (
        <FinancingPanel deal={deal} isBuyer={!!session?.userId && deal.buyerId === session.userId} onChanged={reload} />
      )}

      {(deal.b2bRole === 'SALE' || (me === 'SELLER' && deal.state === 'PROPOSED' && !purchase && !btc)) && (
        <B2bSalePanel deal={deal} milestones={milestones} me={me} isSettlx={isOperator && session?.institution === 'SETTLX'}
          onReload={reload} onOpenDeal={onOpenDeal} />
      )}
      {purchase && (
        <B2bPurchasePanel deal={deal} milestones={milestones} me={me} isSettlx={isOperator && session?.institution === 'SETTLX'}
          onReload={reload} onOpenDeal={onOpenDeal} />
      )}
      {purchaseAcceptOpen && (
        <PurchaseAcceptModal deal={deal} onClose={() => setPurchaseAcceptOpen(false)} onDone={reload} onProfile={onProfile} />
      )}
      {forwardDoc && (
        <ConfirmDialog
          title={t('b2b.forward.title')}
          message={t('b2b.forward.warning')}
          confirmLabel={t('b2b.forward.button')}
          cancelLabel={t('common.cancel')}
          busy={forwardBusy}
          onConfirm={async () => {
            setForwardBusy(true);
            try { await api.forwardDocument(deal.id, forwardDoc.id); toast.success(t('b2b.forward.done')); setForwardDoc(null); }
            catch (e: any) { toast.error(b2bRefusal(e, t) ?? e.message); }
            finally { setForwardBusy(false); }
          }}
          onCancel={() => setForwardDoc(null)}
        />
      )}

      {cancelOpen && (
        <ConfirmDialog
          title={t('dealDetail.cancel.title')}
          message={t('dealDetail.cancel.message')}
          confirmLabel={t('dealDetail.cancel.confirm')}
          cancelLabel={t('dealDetail.cancel.keep')}
          danger
          busy={cancelBusy}
          onConfirm={confirmCancel}
          onCancel={() => !cancelBusy && setCancelOpen(false)}
        >
          {deal.settlementChain === 'securex' && state === 'ACCEPTED' && (
            <p className="text-cream-dim text-sm">
              {btc ? t('btc.cancel.refund', { chain: chainName, transfer: 0.2 })
                : publicCrypto ? t('dealDetail.cancel.publicRefund', { chain: chainName })
                : publicFiat ? t('dealDetail.cancel.fiatRefund') : t('dealDetail.cancel.secureRefund')}
            </p>
          )}
          {btc && state === 'ACCEPTED' && (uncounted === null || isPositive(uncounted)) && (
            <p className="text-amber-700 dark:text-amber-300 text-sm">
              {uncounted === null ? t('btc.cancel.uncountedUnknown') : t('btc.cancel.uncounted', { amount: uncounted })}
            </p>
          )}
          {cancelErr && <p className="text-red-600 dark:text-red-400 text-sm">{cancelErr}</p>}
        </ConfirmDialog>
      )}

      {acceptOpen && (
        <Modal onClose={() => !acceptBusy && setAcceptOpen(false)}>
          <h3 className="text-xl pr-6">{t('dealDetail.acceptModalTitle')}</h3>
          {/* Where a public deal pays the seller; a private back-to-back sale opens this dialog for the carve-out alone. */}
          {deal.privacy === 'PUBLIC' && (deal.rail === 'FIAT' ? (
            <>
              <p className="text-cream-dim text-sm">{t('dealDetail.acceptFiatHint', { currency: deal.currency ?? '' })}</p>
              {acceptProfile ? (
                <div>
                  <span className="label block mb-1.5">{t('dealDetail.payoutAccount')}</span>
                  <VerifiedAccountPicker accounts={acceptProfile.bankAccounts} currency={deal.currency ?? ''}
                    value={acceptAccountId} onChange={(v) => { setAcceptRefusal(null); setAcceptAccountId(v); }}
                    title={t('dealDetail.payoutAccount')} onProfile={onProfile ? () => { setAcceptOpen(false); onProfile(); } : undefined} />
                  {acceptRefusal?.field === 'account' && <p className="text-red-600 dark:text-red-400 text-xs mt-1">{acceptRefusal.text}</p>}
                </div>
              ) : acceptProfileFailed
                ? <p className="text-red-600 dark:text-red-400 text-sm">{t('deals.profileLoadFailed')}</p>
                : <Spinner size={16} />}
              {/* The payout permit is signed with the key vault when accepting (signedBody applies it first). */}
              <p className="text-cream-dim text-xs">{t('dealDetail.acceptFiatPermitHint')}</p>
            </>
          ) : (
            <>
              <TestNetworkNotice network={deal.chain ?? ''} />
              <p className="text-cream-dim text-sm">
                {btc ? t('btc.accept.hint', { chain: chainName, transfer: (acceptProfile?.transferFeeBps ?? 20) / 100 })
                  : t('dealDetail.acceptCryptoHint', { chain: chainName })}
              </p>
              <label className="block">
                <span className="label block mb-1.5">{t('dealDetail.payoutWallet')}</span>
                <input className="field w-full font-mono" value={acceptWallet} spellCheck={false} autoComplete="off"
                  onChange={(e) => { setAcceptRefusal(null); setAcceptWallet(e.target.value); }} />
                {acceptRefusal?.field !== 'wallet' && walletProblem(deal.chain ?? '', acceptWallet, t) && (
                  <p className="text-red-600 dark:text-red-400 text-xs mt-1">{walletProblem(deal.chain ?? '', acceptWallet, t)}</p>
                )}
                {acceptRefusal?.field === 'wallet' && <p className="text-red-600 dark:text-red-400 text-xs mt-1">{acceptRefusal.text}</p>}
              </label>
              {/* The permit is signed with the key vault when accepting (signedBody applies it first). */}
              <p className="text-cream-dim text-xs">{t('dealDetail.acceptPermitHint', { chain: chainName })}</p>
            </>
          ))}
          {riderBlock}
          {/* A refusal that is about neither field: the account mode changed. */}
          {acceptRefusal && acceptRefusal.field !== 'account' && acceptRefusal.field !== 'wallet' && (
            <p className="text-red-600 dark:text-red-400 text-sm">{acceptRefusal.text}</p>
          )}
          {acceptErr && <p className="text-red-600 dark:text-red-400 text-sm">{acceptErr}</p>}
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-ink-600">
            <button className="text-cream-dim hover:text-cream text-sm px-2" disabled={acceptBusy} onClick={() => setAcceptOpen(false)}>{t('common.cancel')}</button>
            <button className="btn-gold inline-flex items-center gap-2" onClick={submitAccept}
              disabled={acceptBusy || (!!riderSale && !riderPreview)
                || (deal.privacy === 'PUBLIC' && (!acceptProfile
                  || (deal.rail === 'FIAT' ? !acceptAccountId : !walletFormatOk(deal.chain ?? '', acceptWallet))))}>
              {acceptBusy && <Spinner size={13} />}{t('dealDetail.acceptDeal')}
            </button>
          </div>
        </Modal>
      )}

      {resignOpen && (
        <Modal onClose={() => !resignBusy && setResignOpen(false)}>
          <h3 className="text-xl pr-6">{t('b2b.sale.rider.resignTitle')}</h3>
          <p className="text-cream-dim text-sm">{t('b2b.sale.rider.resignHint')}</p>
          {riderBlock}
          {resignErr && <p className="text-red-600 dark:text-red-400 text-sm">{resignErr}</p>}
          <div className="flex items-center justify-end gap-3 pt-3 border-t border-ink-600">
            <button className="text-cream-dim hover:text-cream text-sm px-2" disabled={resignBusy} onClick={() => setResignOpen(false)}>{t('common.cancel')}</button>
            <button className="btn-gold inline-flex items-center gap-2" onClick={submitResign} disabled={resignBusy || !riderPreview}>
              {resignBusy && <Spinner size={13} />}{t('b2b.sale.rider.resignButton')}
            </button>
          </div>
        </Modal>
      )}

      {log.length > 0 && (
        <section className="panel p-6 lc-noprint">
          <h3 className="text-lg mb-3">{t('dealDetail.activity')}</h3>
          <ul className="space-y-1.5 text-sm">
            {log.map((e, i) => (
              <li key={i} className={e.ok ? 'text-cream' : 'text-red-600 dark:text-red-400'}>
                <span className="font-medium inline-flex items-center gap-1">
                  {e.ok ? <CheckCircle2 size={13} /> : <XCircle size={13} />} {e.label}
                </span> — {e.detail}
                {e.tx && <> · <TxLink hash={e.tx} chain={deal.settlementChain} className="text-gold hover:text-gold-soft" /></>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <Tabs tabs={tabs} active={activeTab} onChange={(k) => setActiveTab(k as typeof activeTab)} />

      {activeTab === 'documents' && (
      <>
      {/* --- supporting documents: freeform uploads, hash-anchored, no state gate --- */}
      {(isBuyer || isSeller) && (
        <section className="panel p-6 lc-noprint">
          <h3 className="text-lg mb-1">{t('dealDetail.supportingDocsHeading')}</h3>
          <p className="text-cream-dim text-sm">{t('dealDetail.supportingDocsSubtitle')}</p>
          <div className="hr-gold !mx-0 !my-4" />

          <label className="btn-gold inline-block cursor-pointer">
            {docUploadBusy ? t('templates.uploading') : t('deals.addDocuments')}
            <input type="file" multiple className="hidden" disabled={docUploadBusy}
              onChange={(e) => { onSupportingDocs(e.target.files); e.currentTarget.value = ''; }} />
          </label>
          {docs.length === 0 ? (
            <p className="text-cream-dim/60 text-sm mt-3">{t('deals.noDocuments')}</p>
          ) : (
            <div className="mt-4 space-y-2">
              {docs.map((d) => (
                <div key={d.id} className="flex items-center gap-3 p-3 sm:p-4 panel-flat">
                  <span className="w-9 h-9 rounded-full bg-gold/10 text-gold flex items-center justify-center shrink-0">
                    <FileText size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-cream text-sm truncate">{d.filename}</p>
                    <p className="font-mono text-[11px] text-cream-dim/60">{d.sha256.slice(0, 16)}…</p>
                  </div>
                  <p className="text-cream-dim/70 text-xs shrink-0">{new Date(d.uploadedAt).toLocaleString()}</p>
                  {purchase && me === 'BUYER' && (
                    <button className="btn text-xs shrink-0" onClick={() => setForwardDoc(d)}>{t('b2b.forward.button')}</button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* --- official documents (contract, LC, deposit certificate) --- */}
      <section className="panel p-6 lc-noprint">
        <h3 className="text-lg mb-1">{t('officialDocs.heading')}</h3>
        <p className="text-cream-dim text-sm">{t('officialDocs.subtitle')}</p>
        <div className="hr-gold !mx-0 !my-4" />

        {isBuyer && (
          <div className="flex flex-wrap gap-3 mb-5">
            <DocButton
              label={t('officialDocs.purchaseContract')}
              busy={genBusy === 'PURCHASE_CONTRACT'}
              disabled={!!genBusy || milestones.length === 0}
              title={milestones.length === 0 ? t('officialDocs.needMilestones') : ''}
              onClick={() => generateDoc('PURCHASE_CONTRACT')}
            />
            <DocButton
              label={t('officialDocs.letterOfCredit')}
              busy={genBusy === 'LETTER_OF_CREDIT'}
              disabled={!!genBusy || !deal.lcMode}
              title={!deal.lcMode ? t('officialDocs.needLcMode') : ''}
              onClick={() => generateDoc('LETTER_OF_CREDIT')}
            />
            <DocButton
              label={t('officialDocs.depositCertificate')}
              busy={genBusy === 'DEPOSIT_CERTIFICATE'}
              disabled={!!genBusy || !deal.escrowContractId}
              title={!deal.escrowContractId ? t('officialDocs.needEscrow') : ''}
              onClick={() => generateDoc('DEPOSIT_CERTIFICATE')}
            />
          </div>
        )}

        {isSeller && (
          <div className="flex flex-wrap gap-3 mb-5">
            <DocButton
              label={t('officialDocs.proformaInvoice')}
              busy={genBusy === 'PROFORMA_INVOICE'}
              disabled={!!genBusy || state === 'DRAFT'}
              title={state === 'DRAFT' ? t('officialDocs.needSubmitted') : ''}
              onClick={() => generateDoc('PROFORMA_INVOICE')}
            />
            <DocButton
              label={t('officialDocs.commercialInvoice')}
              busy={genBusy === 'COMMERCIAL_INVOICE'}
              disabled={!!genBusy || !active}
              title={!active ? t('officialDocs.needActive') : ''}
              onClick={() => setDocModal(emptyDocModal('COMMERCIAL_INVOICE'))}
            />
            <DocButton
              label={t('officialDocs.deliveryNote')}
              busy={genBusy === 'DELIVERY_NOTE'}
              disabled={!!genBusy || !active || milestones.length === 0}
              title={!active ? t('officialDocs.needActive') : ''}
              onClick={() => setDocModal(emptyDocModal('DELIVERY_NOTE', String(milestones[0]?.seq ?? '')))}
            />
            <DocButton
              label={t('officialDocs.packingList')}
              busy={genBusy === 'PACKING_LIST'}
              disabled={!!genBusy || !active || milestones.length === 0}
              title={!active ? t('officialDocs.needActive') : ''}
              onClick={() => setDocModal(emptyDocModal('PACKING_LIST', String(milestones[0]?.seq ?? '')))}
            />
            <DocButton
              label={t('officialDocs.certificateOfOrigin')}
              busy={genBusy === 'CERTIFICATE_OF_ORIGIN'}
              disabled={!!genBusy || !active}
              title={!active ? t('officialDocs.needActive') : ''}
              onClick={() => setDocModal(emptyDocModal('CERTIFICATE_OF_ORIGIN'))}
            />
            <DocButton
              label={t('officialDocs.insuranceCertificate')}
              busy={genBusy === 'INSURANCE_CERTIFICATE'}
              disabled={!!genBusy || !active}
              title={!active ? t('officialDocs.needActive') : ''}
              onClick={() => setDocModal(emptyDocModal('INSURANCE_CERTIFICATE'))}
            />
          </div>
        )}

        {(isBuyer || isSeller) && (
          <div className="flex flex-wrap gap-3 mb-5">
            <DocButton
              label={t('officialDocs.contractAmendment')}
              busy={genBusy === 'CONTRACT_AMENDMENT'}
              disabled={!!genBusy || amendments.filter((a) => a.status === 'ACCEPTED').length === 0}
              title={amendments.filter((a) => a.status === 'ACCEPTED').length === 0 ? t('officialDocs.needAcceptedAmendment') : ''}
              onClick={() => setDocModal({
                ...emptyDocModal('CONTRACT_AMENDMENT'),
                amendmentId: amendments.find((a) => a.status === 'ACCEPTED')?.id ?? '',
              })}
            />
          </div>
        )}
        {genErr && <p className="text-red-600 dark:text-red-400 text-sm mb-3">{genErr}</p>}

        {genDocs.length === 0 ? (
          <p className="text-cream-dim/60 text-sm">{t('officialDocs.none')}</p>
        ) : (
          <div className="space-y-2">
            {genDocs.map((d) => (
              <div key={d.id} className="flex items-center gap-3 p-3 sm:p-4 panel-flat">
                <span className="w-9 h-9 rounded-full bg-gold/10 text-gold flex items-center justify-center shrink-0">
                  <FileCheck2 size={15} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-cream text-sm truncate">
                    {t(`officialDocs.type.${d.docType}`)}
                    <span className="text-cream-dim/70 text-xs ml-2">{d.lang.toUpperCase()}</span>
                  </p>
                  <p className="font-mono text-[11px] text-cream-dim/60">{d.sha256.slice(0, 24)}…</p>
                </div>
                <div className="text-right shrink-0">
                  <p className="text-cream-dim/70 text-xs">{new Date(d.createdAt).toLocaleString()}</p>
                  <a className="text-gold hover:text-gold-soft text-sm whitespace-nowrap"
                    href={api.generatedDocumentUrl(id, d.id)} target="_blank" rel="noreferrer">
                    {t('officialDocs.download')}
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}

        {docModal && (
          <Modal onClose={() => setDocModal(null)}>
              <h3 className="text-xl pr-6">{t(`officialDocs.type.${docModal.docType}`)}</h3>

              {(docModal.docType === 'DELIVERY_NOTE' || docModal.docType === 'PACKING_LIST'
                || ((docModal.docType === 'COMMERCIAL_INVOICE' || docModal.docType === 'CERTIFICATE_OF_ORIGIN') && milestones.length > 0)) && (
                <label className="block">
                  <span className="label block mb-1.5">{t('officialDocs.milestoneScope')}</span>
                  <SelectModal value={docModal.milestoneSeq}
                    options={[
                      ...((docModal.docType === 'COMMERCIAL_INVOICE' || docModal.docType === 'CERTIFICATE_OF_ORIGIN')
                        ? [{ value: '', label: t('officialDocs.wholeDeal') }] : []),
                      ...milestones.map((m) => ({ value: String(m.seq), label: `#${m.seq} — ${m.title} (${m.pct}%)` })),
                    ]}
                    placeholder={t('officialDocs.milestoneScope')} title={t('officialDocs.milestoneScope')}
                    onChange={(milestoneSeq) => setDocModal({ ...docModal, milestoneSeq })} />
                </label>
              )}

              {(docModal.docType === 'PROFORMA_INVOICE' || docModal.docType === 'COMMERCIAL_INVOICE' || docModal.docType === 'CERTIFICATE_OF_ORIGIN') && (
                <label className="block">
                  <span className="label block mb-1.5">{t('officialDocs.hsCode')}</span>
                  <input className="field w-full" placeholder="e.g. 0801.32"
                    value={docModal.hsCode} onChange={(e) => setDocModal({ ...docModal, hsCode: e.target.value })} />
                </label>
              )}

              {(docModal.docType === 'DELIVERY_NOTE' || docModal.docType === 'PACKING_LIST' || docModal.docType === 'COMMERCIAL_INVOICE') && (
                <label className="block">
                  <span className="label block mb-1.5">{t('officialDocs.logisticsDetails')}</span>
                  <textarea className="field w-full min-h-20" placeholder={t('officialDocs.logisticsPlaceholder')}
                    value={docModal.logisticsDetails} onChange={(e) => setDocModal({ ...docModal, logisticsDetails: e.target.value })} />
                </label>
              )}

              {docModal.docType === 'CERTIFICATE_OF_ORIGIN' && (
                <>
                  <label className="block">
                    <span className="label block mb-1.5">{t('officialDocs.originCountry')}</span>
                    <SelectModal value={docModal.originCountry}
                      options={COUNTRIES.map((c) => ({ value: c.code, label: i18n.language === 'fr' ? c.fr : c.en }))}
                      placeholder={deal.sellerCountry ? t('deals.governingLawDefault', { country: countryLabel(deal.sellerCountry) }) : t('officialDocs.originCountryDefault')}
                      title={t('officialDocs.originCountry')} searchPlaceholder={t('deals.searchCountryPlaceholder')}
                      onChange={(originCountry) => setDocModal({ ...docModal, originCountry })} />
                  </label>
                  <label className="block">
                    <span className="label block mb-1.5">{t('officialDocs.tradeAgreement')}</span>
                    <input className="field w-full" placeholder="e.g. OHADA, AfCFTA, GSP"
                      value={docModal.tradeAgreement} onChange={(e) => setDocModal({ ...docModal, tradeAgreement: e.target.value })} />
                  </label>
                </>
              )}

              {docModal.docType === 'INSURANCE_CERTIFICATE' && (
                <>
                  <p className="text-cream-dim/70 text-xs">{t('officialDocs.insuranceHint')}</p>
                  <label className="block">
                    <span className="label block mb-1.5">{t('officialDocs.insurer')} *</span>
                    <input className="field w-full" value={docModal.insurer}
                      onChange={(e) => setDocModal({ ...docModal, insurer: e.target.value })} />
                  </label>
                  <label className="block">
                    <span className="label block mb-1.5">{t('officialDocs.policyNumber')} *</span>
                    <input className="field w-full" value={docModal.policyNumber}
                      onChange={(e) => setDocModal({ ...docModal, policyNumber: e.target.value })} />
                  </label>
                  <label className="block">
                    <span className="label block mb-1.5">{t('officialDocs.insuredValue')}</span>
                    <input className="field w-full" placeholder={t('officialDocs.insuredValueHint')}
                      value={docModal.insuredValue} onChange={(e) => setDocModal({ ...docModal, insuredValue: e.target.value })} />
                  </label>
                  <label className="block">
                    <span className="label block mb-1.5">{t('officialDocs.coverageType')}</span>
                    <input className="field w-full" placeholder="e.g. All Risks (ICC A)"
                      value={docModal.coverageType} onChange={(e) => setDocModal({ ...docModal, coverageType: e.target.value })} />
                  </label>
                </>
              )}

              {docModal.docType === 'CONTRACT_AMENDMENT' && (
                <label className="block">
                  <span className="label block mb-1.5">{t('officialDocs.amendment')}</span>
                  <SelectModal value={docModal.amendmentId}
                    options={amendments.filter((a) => a.status === 'ACCEPTED').map((a) => ({ value: a.id, label: `#${a.seq} — ${a.description.slice(0, 40)}` }))}
                    placeholder={t('officialDocs.selectAmendment')} title={t('officialDocs.amendment')}
                    onChange={(amendmentId) => setDocModal({ ...docModal, amendmentId })} />
                </label>
              )}

              {genErr && <p className="text-red-600 dark:text-red-400 text-sm">{genErr}</p>}

              <div className="flex gap-3">
                <button
                  disabled={!!genBusy
                    || (MILESTONE_REQUIRED.has(docModal.docType) && !docModal.milestoneSeq)
                    || (docModal.docType === 'INSURANCE_CERTIFICATE' && (!docModal.insurer.trim() || !docModal.policyNumber.trim()))
                    || (docModal.docType === 'CONTRACT_AMENDMENT' && !docModal.amendmentId)}
                  className="btn-gold"
                  onClick={() => generateDoc(docModal.docType, {
                    milestoneSeq: docModal.milestoneSeq ? Number(docModal.milestoneSeq) : undefined,
                    hsCode: docModal.hsCode || undefined,
                    logisticsDetails: docModal.logisticsDetails || undefined,
                    originCountry: docModal.originCountry || undefined,
                    tradeAgreement: docModal.tradeAgreement || undefined,
                    insurer: docModal.insurer || undefined,
                    policyNumber: docModal.policyNumber || undefined,
                    insuredValue: docModal.insuredValue || undefined,
                    coverageType: docModal.coverageType || undefined,
                    amendmentId: docModal.amendmentId || undefined,
                  })}>
                  {genBusy === docModal.docType ? t('deals.creating') : t('officialDocs.generate')}
                </button>
                <button onClick={() => setDocModal(null)} className="text-cream-dim hover:text-cream text-sm px-2">{t('common.cancel')}</button>
              </div>
          </Modal>
        )}
      </section>

      {/* --- contract amendments (bilateral) --- */}
      <section className="panel p-6 lc-noprint">
        <h3 className="text-lg mb-1">{t('officialDocs.amendmentsHeading')}</h3>
        <p className="text-cream-dim text-sm">{t('officialDocs.amendmentsSubtitle')}</p>
        <div className="hr-gold !mx-0 !my-4" />

        {(isBuyer || isSeller) && (
          <div className="flex gap-2 mb-5">
            <input className="field flex-1" placeholder={t('officialDocs.amendmentPlaceholder')}
              value={amendDraft} onChange={(e) => setAmendDraft(e.target.value)} />
            <button disabled={amendBusy === 'propose' || !amendDraft.trim()} className="btn-gold whitespace-nowrap"
              onClick={proposeAmendment}>
              {amendBusy === 'propose' ? t('deals.creating') : t('officialDocs.proposeAmendment')}
            </button>
          </div>
        )}
        {amendErr && <p className="text-red-600 dark:text-red-400 text-sm mb-3">{amendErr}</p>}

        {amendments.length === 0 ? (
          <p className="text-cream-dim/60 text-sm">{t('officialDocs.noAmendments')}</p>
        ) : (
          <div className="space-y-2">
            {amendments.map((a) => {
              const myParty = isBuyer ? 'BUYER' : isSeller ? 'SELLER' : null;
              const canRespond = a.status === 'PROPOSED' && myParty && myParty !== a.proposedBy;
              return (
                <div key={a.id} className="flex items-start gap-3 p-3 sm:p-4 panel-flat">
                  <span className="w-9 h-9 rounded-full bg-gold/10 text-gold flex items-center justify-center shrink-0">
                    <FileEdit size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-cream-dim/70 text-xs">
                        #{a.seq} · {t(`officialDocs.proposedBy.${a.proposedBy}`)} · {new Date(a.createdAt).toLocaleDateString()}
                      </span>
                      <StatusPill label={amendmentStatusLabel(t, a.status)} tone={amendmentStatusTone(a.status)} />
                    </div>
                    <p className="text-cream text-sm mt-1">{a.description}</p>
                    {canRespond && (
                      <div className="flex gap-2 mt-2">
                        <button disabled={amendBusy === a.id} className="btn-gold !py-1 !px-3 text-xs"
                          onClick={() => respondAmendment(a.id, true)}>{t('officialDocs.acceptAmendment')}</button>
                        <button disabled={amendBusy === a.id} className="btn !py-1 !px-3 text-xs border-red-500/40 hover:border-red-400 hover:text-red-300"
                          onClick={() => respondAmendment(a.id, false)}>{t('officialDocs.rejectAmendment')}</button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* --- Letter of Credit document (LC deals only) --- */}
      {deal.lcMode && (
        <section className="panel p-6 lc-document">
          <div className="flex items-center justify-between mb-4 lc-noprint">
            <h3 className="text-lg">{t('lc.tabTitle')}</h3>
            <button onClick={() => window.print()} className="btn text-sm">
              {t('lc.print')}
            </button>
          </div>
          <div className="hr-gold !mx-0 !my-4 lc-noprint" />

          <article className="space-y-4 text-sm leading-relaxed text-cream">
            <p className="text-base font-medium">{t('lc.heading')}</p>
            <p>{t('lc.preamble', { reference: deal.reference, date: new Date().toLocaleDateString() })}</p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div><span className="label block mb-1">{t('lc.applicant')}</span>{applicantName}</div>
              <div><span className="label block mb-1">{t('lc.beneficiary')}</span>{beneficiaryName}</div>
            </div>

            <p>{t('lc.amountClause', {
              amount: btc ? fmtBtc(deal.totalAmount) : deal.totalAmount,
              currency: deal.fundingCurrency,
              payoutCurrency: deal.payoutCurrency,
            })}</p>

            {deal.assetDescription && (
              <p>{t('lc.goodsClause', { description: deal.assetDescription })}</p>
            )}

            <div>
              <span className="label block mb-2">{t('lc.documentsRequired')}</span>
              {milestones.length === 0 ? (
                <p className="text-cream-dim/60">{t('lc.noMilestones')}</p>
              ) : (
                <ol className="list-decimal ml-5 space-y-1">
                  {milestones.map((m) => (
                    <li key={m.id}>
                      {m.title} — {m.pct}% ({trancheText(m)} {deal.fundingCurrency})
                    </li>
                  ))}
                </ol>
              )}
            </div>

            {docs.length > 0 && (
              <div>
                <span className="label block mb-2">{t('lc.documentsPresented')}</span>
                <ul className="space-y-1">
                  {docs.map((d) => (
                    <li key={d.id} className="text-cream-dim">
                      {d.filename} <span className="font-mono text-[11px] text-cream-dim/70">({d.sha256.slice(0, 16)}…)</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <p>{t('lc.expiryClause', {
              days: Math.round(deal.refundDeadline
                ? (new Date(deal.refundDeadline).getTime() - Date.now()) / 86400000
                : 0),
              date: deal.refundDeadline ? new Date(deal.refundDeadline).toLocaleDateString() : t('lc.notSet'),
            })}</p>

            <p className="text-cream-dim text-xs pt-2">{t('lc.footer')}</p>

            {/* Signature blocks for the printed LC */}
            <div className="lc-signatures">
              <div className="lc-sig-block">
                <div className="lc-sig-line" />
                <div className="lc-sig-label">{t('lc.sigApplicant')}</div>
                <div className="lc-sig-name">{applicantName}</div>
                <div className="lc-sig-date">{t('lc.sigDate')}: _______________</div>
              </div>
              <div className="lc-sig-block">
                <div className="lc-sig-line" />
                <div className="lc-sig-label">{t('lc.sigBeneficiary')}</div>
                <div className="lc-sig-name">{beneficiaryName}</div>
                <div className="lc-sig-date">{t('lc.sigDate')}: _______________</div>
              </div>
            </div>
          </article>
        </section>
      )}
      </>
      )}

      {activeTab === 'milestones' && (
      <>
      {/* --- milestones (interactive) --- */}
      <section className="panel p-6 lc-noprint">
        <h3 className="text-lg mb-4">{t('dealDetail.milestones')}</h3>
        {milestones.length === 0 ? (
          <p className="text-cream-dim/60 text-sm">{t('dealDetail.noMilestones')}</p>
        ) : (
          <>
          {/* Horizontal milestone cards — number/title/state on the left, amount + actions on the right. */}
          <div className="space-y-2.5">
            {milestones.map((m) => (
              <div key={m.id} className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 bg-ink-900/40 border border-ink-600/60 rounded-2xl">
                <div className="flex items-center gap-3 min-w-0">
                  <span className="w-9 h-9 rounded-full bg-gold/10 text-gold flex items-center justify-center text-xs font-semibold shrink-0">
                    {m.seq}
                  </span>
                  <div className="min-w-0">
                    <div className="text-cream font-medium truncate">{m.title}</div>
                    <div className="text-cream-dim text-xs mt-0.5">
                      {m.pct}% · {trancheText(m)} {deal.fundingCurrency}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-3 shrink-0 sm:justify-end">
                  <StatusPill label={milestoneStateLabel(t, m.state)} tone={milestoneStateTone(m.state)} />
                  {rowActions(m)}
                </div>
              </div>
            ))}
          </div>
          </>
        )}
      </section>

      {deal.settlementChain === 'securex' && !purchase && !btc && (state === 'ACTIVE' || state === 'DISPUTED') && (
        <TopUpPanel dealId={deal.id} currency={deal.rail === 'FIAT' && deal.currency ? deal.currency : deal.fundingCurrency}
          isBuyer={isBuyer} onChanged={reload} />
      )}

      {inspections && inspections.milestones.length > 0 && (
        <InspectionsSection deal={deal} data={inspections} me={me} onChanged={reload} />
      )}

      {/* --- physical control (missions) --- */}
      {missions.length > 0 && (
        <section className="panel p-6 lc-noprint">
          <h3 className="text-lg mb-4">{t('dealDetail.controlHeading')}</h3>
          <div className="space-y-4">
            {missions.map((m) => (
              <div key={m.id} className="rounded-md border border-ink-600 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-cream">{m.controllerName}</span>
                    <span className="text-cream-dim/70 text-xs ml-2">
                      {t('dealDetail.controlScore')} {m.assignmentScore} · {t('control.milestone')} {m.milestone?.seq}: {m.milestone?.title}
                    </span>
                  </div>
                  <StatusPill label={missionStatusLabel(t, m.status)} tone={missionStatusTone(m.status)} />
                </div>

                <div className="mt-3 flex flex-wrap gap-4 text-xs">
                  <CheckTag ok={m.lcVerified} label={t('dealDetail.controlLc')} pending={m.status === 'ASSIGNED' || m.status === 'ACCEPTED'} />
                  <CheckTag ok={m.deliveryNoteVerified} label={t('dealDetail.controlDeliveryNote')} pending={m.status === 'ASSIGNED' || m.status === 'ACCEPTED'} />
                  <CheckTag ok={m.contentsMatch} label={t('dealDetail.controlContents')} pending={m.status === 'ASSIGNED' || m.status === 'ACCEPTED'} />
                </div>

                {m.notes && <p className="text-cream-dim text-sm mt-3 italic">« {m.notes} »</p>}

                {m.photos.length > 0 && (
                  <div className="mt-3">
                    <span className="label">{t('control.photos')} ({m.photos.length})</span>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {m.photos.map((p) => (
                        <a key={p.id} href={api.missionPhotoUrl(m.id, p.id)} target="_blank" rel="noreferrer"
                          className="relative block">
                          <img src={api.missionPhotoUrl(m.id, p.id)} alt={p.filename}
                            className="w-20 h-20 object-cover rounded-md border border-ink-600" />
                          {p.lat !== undefined && (
                            <span title={`${p.lat}, ${p.lng}`}
                              className="absolute bottom-0.5 right-0.5 text-[10px]">📍</span>
                          )}
                        </a>
                      ))}
                    </div>
                  </div>
                )}

                {m.paidTxHash && (
                  <p className="text-emerald-700/90 dark:text-emerald-300/90 text-xs mt-3">
                    {t('dealDetail.controllerPaid', { amount: Number(m.feeAmount ?? 0).toFixed(0) })}
                    {' · '}
                    <TxLink hash={m.paidTxHash} chain={deal.settlementChain} className="text-gold hover:text-gold-soft" />
                  </p>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* --- documents --- */}
      <section className="panel p-6 lc-noprint">
        <h3 className="text-lg mb-4">{t('dealDetail.documents')}</h3>
        {docs.length === 0 ? (
          <p className="text-cream-dim/60 text-sm">{t('dealDetail.noDocuments')}</p>
        ) : (
          <ul className="space-y-1.5 text-sm">
            {docs.map((d) => (
              <li key={d.id} className="flex items-center gap-3">
                <span className="text-cream">{d.filename}</span>
                <span className="font-mono text-[11px] text-cream-dim/70">{d.sha256.slice(0, 24)}…</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      </>
      )}

      {/* Buyers reach this tab too: they cast the second approval on releases
          and finalisation now that Delubac only custodies fiat. Left as
          `isOperator`, the tab appeared in the tab bar and rendered nothing. */}
      {activeTab === 'governance' && canApprove && !purchase && (
      <>
      <p className="text-cream-dim/60 text-xs">{t('dealDetail.governanceHint')}</p>
      {!showFinaliseGov && !showReleaseGov && !showRefundGov && (
        <section className="panel p-6 lc-noprint">
          <p className="text-cream-dim/60 text-sm">{t('dealDetail.governanceNone')}</p>
        </section>
      )}
      {/* --- finalise: SettlX + the buyer --- */}
      {showFinaliseGov && publicFundingComing && (
        <p className="text-cream-dim text-sm lc-noprint">{t('modes.refusal.PUBLIC_FUNDING_NOT_READY')}</p>
      )}
      {showFinaliseGov && (
        <Governance
          chain={deal.settlementChain}
          title={t('dealDetail.finaliseTitle')}
          kind="FINALISE"
          proposal={finalise}
          busy={busy}
          variant="gold"
          me={me}
          onPropose={() =>
            run(`propose finalise (${me})`, async () => api.proposeFinalise(id, await signedBody(deal, me, 'finalise')), (r) => ({
              detail: `${r.signaturesCollected}/${r.threshold} — ${r.status}`,
            }))}
          onCosign={() =>
            run(`co-sign finalise (${me})`, async () => api.cosignFinalise(id, await signedBody(deal, me, 'finalise')), (r) => ({
              detail: r.status === 'EXECUTED' ? `EXECUTED · ${r.state}` : `${r.signaturesCollected}/${r.threshold}`,
              tx: r.txHash,
            }))}
        />
      )}

      {showReleaseGov && (
        <Governance
          chain={deal.settlementChain}
          title={t('dealDetail.releaseLegacy')}
          kind="RELEASE"
          proposal={release}
          busy={busy}
          variant="gold"
          me={me}
          onPropose={() =>
            run(`propose release (${me})`, () => api.proposeRelease(id), (r) => ({
              detail: `${r.signaturesCollected}/${r.threshold} — ${r.status}`,
            }))}
          onCosign={() =>
            run(`co-sign release (${me})`, () => api.cosignRelease(id), (r) => ({
              detail: r.status === 'EXECUTED' ? `EXECUTED · paid ${money(r.sellerPayout)}` : `${r.signaturesCollected}/${r.threshold}`,
              tx: r.txHash,
            }))}
        />
      )}

      {showRefundGov && (
        <Governance
          chain={deal.settlementChain}
          title={t('dealDetail.refundDispute')}
          kind="REFUND"
          proposal={refund}
          busy={busy}
          variant="danger"
          me={me}
          onPropose={() =>
            run(`propose refund (${me})`, async () => api.proposeRefund(id, undefined, await signedBody(deal, me, 'refund')), (r) => ({
              detail: `${r.signaturesCollected}/${r.threshold} — ${r.status}`,
            }))}
          onCosign={() =>
            run(`co-sign refund (${me})`, async () => api.cosignRefund(id, undefined, await signedBody(deal, me, 'refund')), (r) => ({
              detail: r.status === 'EXECUTED' ? `EXECUTED · refunded ${money(r.refundedAmount)}` : `${r.signaturesCollected}/${r.threshold}`,
              tx: r.txHash,
            }))}
        />
      )}

      {/* legacy manual pipeline — rarely needed since automation, kept for
          completeness but collapsed so it doesn't compete for attention */}
      <section className="panel p-6 lc-noprint">
        <details>
          <summary className="text-lg cursor-pointer select-none text-cream-dim hover:text-cream">{t('dealDetail.lifecycleLegacy')}</summary>
          <div className="flex flex-wrap gap-2 mt-4">
            <Step label={`1 ${t('dealDetail.compliance')}`} actionKey="1 Compliance" busy={busy} onClick={() => run('1 Compliance', () => api.compliance(id))} />
            <Step label={`2 ${t('dealDetail.escrow')}`} actionKey="2 Escrow" busy={busy} onClick={() => run('2 Escrow', () => api.escrow(id), (r) => ({ detail: r.state }))} />
            <Step label={`3 ${t('dealDetail.inspection')}${cross ? ' + swap' : ''}`} actionKey={`3 Inspection${cross ? ' + swap' : ''}`} busy={busy}
              onClick={() => run(`3 Inspection${cross ? ' + swap' : ''}`, () => api.inspection(id), (r) => ({
                detail: `funded ${r.invoiceFunded}${r.swapRate ? ` @${r.swapRate}` : ''}`, tx: r.swapTxHash ?? r.fundTxHash,
              }))} />
            <Step label={`4 ${t('dealDetail.conditions')}`} actionKey="4 Conditions" busy={busy} onClick={() => run('4 Conditions', () => api.conditions(id))} />
          </div>
        </details>
      </section>
      </>
      )}

      {activeTab === 'compliance' && isOperator && !isCustodian && <ComplianceRecord dealId={id} />}

      {activeTab === 'history' && (
      <>
      {txs.length > 0 && (
        <section className="panel p-6 lc-noprint">
          <h3 className="text-lg mb-3">{t('dealDetail.transactions')}</h3>
          <div className="space-y-2">
            {txs.map((tx, i) => {
              const Icon = TX_ICON[tx.type] ?? Coins;
              return (
                <div key={i} className="flex items-center gap-3 p-3 sm:p-4 panel-flat">
                  <span className="w-9 h-9 rounded-full bg-gold/10 text-gold flex items-center justify-center shrink-0">
                    <Icon size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-cream text-sm truncate">{tx.label}</p>
                    <p className="text-cream-dim/70 text-xs">{new Date(tx.at).toLocaleString()}</p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-cream-dim text-sm">{tx.amount ? `${fmtAmount(tx.amount, tx.currency)} ${tx.currency}` : '—'}</p>
                    <TxLink hash={tx.txHash} chain={deal.settlementChain} className="text-gold hover:text-gold-soft text-xs" />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className="panel p-6 lc-noprint">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-lg inline-flex items-center gap-1.5"><History size={16} className="text-gold/70" />{t('dealDetail.auditTrail')}</h3>
          <div className="flex items-center gap-3">
            {audit && (
              <span className={`inline-flex items-center gap-1 text-xs ${audit.chainIntact ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600 dark:text-red-400'}`}>
                {audit.chainIntact ? <ShieldCheck size={13} /> : <ShieldAlert size={13} />}
                {audit.count} · {audit.chainIntact ? t('dealDetail.intact') : t('dealDetail.broken')}
              </span>
            )}
            <button onClick={() => setAuditOpen((o) => !o)} className="text-gold hover:text-gold-soft text-sm transition-colors inline-flex items-center gap-1">
              {auditOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              {auditOpen ? t('dealDetail.auditHide') : t('dealDetail.auditShow')}
            </button>
          </div>
        </div>
        {auditOpen && (
          <ul className="space-y-2 text-sm border-t border-ink-600 pt-3">
            {(audit?.events ?? []).map((e, i) => {
              const Icon = AUDIT_ICON[e.eventType] ?? GitCommitHorizontal;
              const detail = auditEventDetail(e.eventType, e.payload);
              return (
                <li key={i} className="flex items-start gap-2">
                  <Icon size={14} className="text-cream-dim mt-0.5 flex-shrink-0" />
                  <div className="min-w-0">
                    <span className="text-cream">{auditEventLabel(e.eventType)}</span>
                    {detail && <span className="text-cream-dim"> — {detail}</span>}
                    <div className="text-cream-dim/60 text-xs">
                      {new Date(e.createdAt).toLocaleString(i18n.language === 'fr' ? 'fr-FR' : 'en-GB')} · {e.actor}
                    </div>
                  </div>
                </li>
              );
            })}
            {(!audit || audit.events.length === 0) && <li className="text-cream-dim/60">{t('dealDetail.noActions')}</li>}
          </ul>
        )}
      </section>
      </>
      )}
    </div>
  );
}

function DocButton({ label, busy, disabled, title, onClick }: {
  label: string; busy: boolean; disabled: boolean; title?: string; onClick: () => void;
}) {
  return (
    <button onClick={onClick} disabled={disabled} title={title} className="btn text-sm">
      {busy ? <Spinner size={13} /> : `+ ${label}`}
    </button>
  );
}

function Governance({
  title, kind, proposal, busy, variant, me, onPropose, onCosign, chain,
}: {
  title: string;
  /** The deal's chain, for how its transactions are shown. */
  chain?: string;
  kind: 'RELEASE' | 'REFUND' | 'FINALISE';
  proposal: Proposal | null;
  busy: string;
  variant: 'gold' | 'danger';
  me?: string;
  onPropose: () => void;
  onCosign: () => void;
}) {
  const { t } = useTranslation();
  const p = proposal;
  const collected = p?.signaturesCollected ?? 0;
  const threshold = p?.threshold ?? 2;
  const status = p?.status ?? 'NONE';
  const signedBy = new Set((p?.approvals ?? []).map((a) => a.approver));
  const executed = status === 'EXECUTED';
  const iSigned = me ? signedBy.has(me) : true;
  // Enough approvals collected but not executed — the on-chain step failed or
  // has not run (most often: the approval was recorded, then the passkey
  // check stopped the request). It needs no further signature; one of those
  // who approved sends theirs again, and the server carries on to execute.
  const thresholdMet = collected >= threshold;
  const btnCls = variant === 'gold' ? 'btn-gold' : 'btn border-red-500/40 hover:border-red-400 hover:text-red-300';

  return (
    <section className="panel p-6 lc-noprint">
      <div className="flex items-center justify-between mb-1">
        <h3 className="text-lg">{title}</h3>
        <span className="label">{t('dealDetail.approvalsOf', { collected, threshold })}{executed ? ` · ${t('dealDetail.executed')}` : ''}</span>
      </div>
      <div className="hr-gold !mx-0 !my-4" />

      <div className="flex gap-2 mb-4">
        {approverChips(kind, signedBy).map((a) => {
          const has = signedBy.has(a);
          return (
            <span key={a}
              className={`px-3 py-1 rounded-full border text-xs tracking-wide inline-flex items-center gap-1 ${
                has ? 'border-emerald-600/50 text-emerald-700 dark:border-emerald-400/40 dark:text-emerald-300' : 'border-ink-600 text-cream-dim/60'
              }`}>
              {has && <CheckCircle2 size={12} />}{a}
            </span>
          );
        })}
      </div>

      {executed ? (
        <p className="text-emerald-700 dark:text-emerald-300 text-sm">
          {t('dealDetail.executedMsg', { title })}
          {p?.txHash && <> · <TxLink hash={p.txHash} chain={chain} className="text-gold hover:text-gold-soft" /></>}
        </p>
      ) : status === 'NONE' ? (
        <div className="flex flex-wrap items-center gap-2">
          <button disabled={!!busy || !me} className={btnCls} onClick={onPropose}>
            {busy.startsWith(`propose ${kind.toLowerCase()}`) ? <Spinner size={13} /> : t('dealDetail.proposeAs', { me: me ?? '—' })}
          </button>
        </div>
      ) : thresholdMet ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-cream-dim text-sm">{t('dealDetail.thresholdMetNotExecuted')}</p>
          {me && signedBy.has(me) && (
            <button disabled={!!busy} className={btnCls} onClick={onCosign}>
              {busy.startsWith(`co-sign ${kind.toLowerCase()}`) ? <Spinner size={13} /> : t('dealDetail.finishNow')}
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-cream-dim text-sm mr-1">{t('dealDetail.awaitingCosign')}</span>
          {iSigned ? (
            <span className="text-cream-dim/60 text-sm">{t('dealDetail.hasSignedNeedsOther', { me })}</span>
          ) : (
            <button disabled={!!busy} className={btnCls} onClick={onCosign}>
              {busy.startsWith(`co-sign ${kind.toLowerCase()}`) ? <Spinner size={13} /> : t('dealDetail.cosignAsFull', { me: me ?? '—' })}
            </button>
          )}
          {thresholdMet && (
            <span className="text-cream-dim/60 text-sm">{t('dealDetail.allSigned')}</span>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * A transaction, linked to its explorer. Stellar's is public; SecureX is a
 * private chain with no public explorer, so its hash is shown, not linked.
 */
function TxLink({ hash, chain, className }: { hash: string; chain?: string; className?: string }) {
  const { t } = useTranslation();
  if (chain === 'securex') {
    return <span className={`font-mono ${className ?? ''}`} title={hash}>{t('dealDetail.securexTx', { hash: `${hash.slice(0, 8)}…${hash.slice(-4)}` })}</span>;
  }
  return (
    <a className={className} target="_blank" rel="noreferrer" href={`https://stellar.expert/explorer/testnet/tx/${hash}`}>{t('dealDetail.tx')}</a>
  );
}

function Meta({ label, value, mono, icon: Icon }: { label: string; value: string; mono?: boolean; icon?: ComponentType<{ size?: number; className?: string }> }) {
  return (
    <div>
      <div className="label mb-1 inline-flex items-center gap-1.5">{Icon && <Icon size={12} />}{label}</div>
      <div className={`text-cream ${mono ? 'font-mono text-xs break-all' : ''}`}>{value}</div>
    </div>
  );
}

function CheckTag({ ok, label, pending }: { ok: boolean; label: string; pending: boolean }) {
  const cls = ok ? 'text-emerald-700 dark:text-emerald-300' : pending ? 'text-cream-dim/60' : 'text-red-700 dark:text-red-300';
  const Icon = ok ? CheckCircle2 : pending ? Loader2 : XCircle;
  return <span className={`inline-flex items-center gap-1 ${cls}`}><Icon size={13} className={pending ? 'animate-spin' : ''} /> {label}</span>;
}

function Step({ label, onClick, busy, actionKey, variant }: { label: string; onClick: () => void; busy: string; actionKey: string; variant?: 'gold' | 'danger' }) {
  const cls = variant === 'gold' ? 'btn-gold'
    : variant === 'danger' ? 'btn border-red-500/40 hover:border-red-400 hover:text-red-300'
    : 'btn';
  const isBusy = busy === actionKey;
  return (
    <button onClick={onClick} disabled={!!busy} className={cls}>
      {isBusy ? <Spinner size={13} /> : label}
    </button>
  );
}
