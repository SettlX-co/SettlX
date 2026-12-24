import type {
  InspectionCriterion, InspectionFileKind, InspectionGoods, InspectionOfferStatus, InspectionOrderStatus, InspectionScope,
  InspectionVerdict,
} from '@settlx/shared';

/** Who carries an order to the inspection companies (provider.ts). */
export type ProviderName = 'manual' | 'outspection';

export interface InspectionOrder {
  id: string;
  dealId: string;
  milestoneSeq: number;
  provider: ProviderName;
  /** Outspection's request id, entered by the operator. */
  externalRef: string | null;
  status: InspectionOrderStatus;
  acceptedOfferId: string | null;
  /** The accepted offer's price in the deal's currency, two decimals. */
  feeAmount: string | null;
  /** Which order of its milestone this is, from 0: picks the charge nonce (securex/nonces.ts). */
  chargeSlot: number;
  chargeTx: string | null;
  /** When the fund charge was last tried (set when the buyer accepts), and the hash of one left in flight: the machine's settle horizon runs from it. */
  chargeAttemptAt: Date | null;
  chargePendingTx: string | null;
  scheduledFor: string | null;
  verdict: InspectionVerdict | null;
  conditionalAcceptedAt: Date | null;
  /** What Outspection kept when an accepted order was cancelled. */
  cancellationFee: string | null;
  /** What that cancellation leaves owing the buyer: the fee charged less what Outspection kept. */
  refundDue: string | null;
  /** When SettlX paid it back, outside the escrow, and the payment's reference. */
  refundPaidAt: Date | null;
  refundRef: string | null;
  inviteList: string[];
  reinspectionOf: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface InspectionOffer {
  id: string;
  orderId: string;
  dealId: string;
  company: string;
  providerRef: string | null;
  price: string;
  currency: string;
  includes: string | null;
  excludes: string | null;
  proposedDate: string | null;
  accreditation: string | null;
  rating: string | null;
  validUntil: string | null;
  status: InspectionOfferStatus;
  createdAt: Date;
}

export interface InspectionResult {
  id: string;
  orderId: string;
  dealId: string;
  criterion: string;
  measured: string;
  limit: string | null;
  ok: boolean;
  comment: string | null;
}

export interface InspectionFileRow {
  id: string;
  orderId: string;
  dealId: string;
  kind: InspectionFileKind;
  filename: string;
  storageRef: string;
  iv: string;
  authTag: string;
  /** The file's own key, sealed under its deal's (doc-crypto.ts); null for a file stored before, under the platform key. */
  wrappedKey: string | null;
  sha256: string;
  version: number;
  uploadedBy: string;
  createdAt: Date;
}

/** A milestone as the order machine and the release gate read it (milestone-terms.ts toMilestoneInspection). */
export interface MilestoneInspection {
  id: string;
  seq: number;
  title: string;
  inspectionRequired: boolean;
  inspectionScopes: InspectionScope[];
  inspectionCriteria: InspectionCriterion[] | null;
  inspectionGoods: InspectionGoods | null;
  inspectionWaivedAt: Date | null;
}

export type NewOrder = Pick<InspectionOrder, 'dealId' | 'milestoneSeq' | 'provider' | 'chargeSlot' | 'reinspectionOf'>;
export type OrderPatch = Partial<Pick<InspectionOrder,
  'status' | 'externalRef' | 'acceptedOfferId' | 'feeAmount' | 'chargeTx' | 'chargeAttemptAt' | 'chargePendingTx' | 'scheduledFor' | 'verdict'
  | 'conditionalAcceptedAt' | 'cancellationFee' | 'refundDue'>>;
export type NewOffer = Omit<InspectionOffer, 'id' | 'status' | 'createdAt'>;
export type NewResult = Omit<InspectionResult, 'id' | 'orderId' | 'dealId'>;
/** Its id is chosen by the caller: the file was sealed with it (doc-crypto.ts). */
export type NewFile = Omit<InspectionFileRow, 'version' | 'createdAt'>;

/**
 * Where orders and their offers, results and files are kept. The drizzle
 * store (store.ts) and the tests' in-memory store keep one contract, so the
 * order machine tested against the one behaves the same against the other.
 */
export interface InspectionStore {
  order(id: string): Promise<InspectionOrder | null>;
  /** A deal's orders, or one milestone's, oldest first (by milestone, then charge slot). */
  ordersOf(dealId: string, seq?: number): Promise<InspectionOrder[]>;
  /** Null when the milestone already has a live order or the slot is taken: the database's unique indexes decide. */
  insertOrder(o: NewOrder): Promise<InspectionOrder | null>;
  /** Moves the order only while its status is one of `from`, so two racing moves cannot both happen; null otherwise. */
  updateOrder(id: string, from: readonly InspectionOrderStatus[], patch: OrderPatch): Promise<InspectionOrder | null>;
  offers(orderId: string): Promise<InspectionOffer[]>;
  insertOffer(o: NewOffer): Promise<InspectionOffer>;
  setOfferStatus(ids: readonly string[], status: InspectionOfferStatus): Promise<void>;
  /** In the milestone's criteria order. */
  results(orderId: string): Promise<InspectionResult[]>;
  /**
   * Moves the order out of `from` with `patch` and replaces its results with `rows`, keeping their order, in one step:
   * null when the status compare-and-set loses, and then no result is written.
   */
  publishResults(orderId: string, from: readonly InspectionOrderStatus[], rows: readonly NewResult[], patch: OrderPatch): Promise<InspectionOrder | null>;
  files(orderId: string): Promise<InspectionFileRow[]>;
  file(id: string): Promise<InspectionFileRow | null>;
  /** Stores the file as the next version of its kind on the order. Nothing is ever overwritten. */
  insertFile(f: NewFile): Promise<InspectionFileRow>;
  /** Sets the milestone waiver only if it is not set yet; false when it already was, so one request audits it. */
  setWaived(dealId: string, seq: number, at: Date): Promise<boolean>;
  /** Marks a REPORTED, CONDITIONAL order accepted with reserve only if it is not yet; null otherwise, so it happens once. */
  markConditionalAccepted(id: string, at: Date): Promise<InspectionOrder | null>;
  listQueue(statuses: readonly InspectionOrderStatus[]): Promise<InspectionOrder[]>;
  /** Records a refund paid on a CANCELLED order that owes one and is not yet paid; null otherwise, so it is recorded once. */
  markRefundPaid(id: string, at: Date, ref: string): Promise<InspectionOrder | null>;
}
