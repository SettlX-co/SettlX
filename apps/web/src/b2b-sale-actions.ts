/**
 * Which back-to-back sale actions a deal page offers. Pure, no imports: tested from the deal engine
 * (services/deal-engine/src/web-b2b-sale-actions.test.ts). The server decides in each case; these only keep the page
 * from offering what it would refuse, or hiding what it would take.
 */

/** Sale states in which its escrow may hold a release whose bookkeeping failed: live, disputed, refunded, completed. */
const RELEASED_FROM = new Set(['ACTIVE', 'DISPUTED', 'REFUNDED', 'COMPLETED']);

/**
 * SettlX's "record a release made on chain" (POST /v1/admin/deals/:id/milestones/:seq/record-release): offered on every
 * sale the release watch reads (links ACTIVE or CLOSED, spec D13), a refunded one included, while a milestone is not
 * recorded as released.
 */
export function canRecordRelease(i: { isSettlx: boolean; linkState: string | null; dealState: string; unreleased: number }): boolean {
  return i.isSettlx && (i.linkState === 'ACTIVE' || i.linkState === 'CLOSED') && RELEASED_FROM.has(i.dealState) && i.unreleased > 0;
}

/**
 * The trader's "sign the carve-out again" (POST /v1/deals/:id/rider): on an accepted sale whose purchase is linked, for
 * when the signature given at acceptance no longer matches (the funding says so). The server also refuses a sale
 * already funded.
 */
export function canResignRider(i: { me?: string; dealState: string; linkState: string | null }): boolean {
  return i.me === 'SELLER' && i.dealState === 'ACCEPTED' && i.linkState === 'LINKED';
}
