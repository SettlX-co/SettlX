import 'dotenv/config';
import { DealRepository } from './deal.repository';

/**
 * Create and approve a KYC record for an existing customer, from the shell.
 *
 * Needed because the gate is retroactive: every account that existed before
 * KYC landed has no submission, so it cannot create deals. Demo accounts and
 * any live party in that position need a record before they can trade again.
 *
 * The approval is recorded exactly as an operator's would be — same table,
 * same audit event — but `reviewedBy` says SETTLX_CLI rather than SETTLX, so a
 * decision made by whoever had shell access is never mistaken later for one a
 * named operator made in the review queue. An audit trail that cannot tell
 * those apart is worth less than one that can.
 *
 *   KYC_EMAIL=buyer@demo.settlx pnpm kyc:approve
 *   KYC_EMAIL=x@y.z KYC_NAME='Acme Trading' KYC_COUNTRY=FR pnpm kyc:approve
 */

async function main() {
  const repo = new DealRepository();
  const email = (process.env.KYC_EMAIL ?? '').trim().toLowerCase();
  if (!email) throw new Error('KYC_EMAIL must be set');

  const customer = await repo.findCustomerByEmail(email);
  if (!customer) throw new Error(`no customer found for ${email}`);

  const existing = await repo.kycForUser(customer.userId);
  if (existing?.status === 'APPROVED') {
    console.log(`${email} is already verified — nothing to do`);
    process.exit(0);
  }

  const submission = await repo.upsertKyc({
    userId: customer.userId,
    legalName: process.env.KYC_NAME ?? customer.displayName ?? email,
    companyName: process.env.KYC_COMPANY,
    registrationNumber: process.env.KYC_REGISTRATION,
    countryCode: (process.env.KYC_COUNTRY ?? 'FR').toUpperCase(),
    documentType: 'passport',
  });
  if (!submission) throw new Error('could not create the submission');

  const decided = await repo.decideKyc(submission.id, {
    status: 'APPROVED',
    reviewedBy: 'SETTLX_CLI',
    note: 'Approved from the shell — see kyc:approve',
  });

  await repo.recordAudit(null, customer.userId, 'KYC_DECIDED', {
    submissionId: submission.id, subject: customer.userId,
    decision: 'APPROVE', reviewedBy: 'SETTLX_CLI',
  }).catch(() => undefined);

  console.log(`${email} -> ${decided?.status} (tier ${decided?.tier})`);
  process.exit(0);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
