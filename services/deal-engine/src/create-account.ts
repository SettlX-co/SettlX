import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { keys, hashPassword } from './crypto';
import { DealRepository } from './deal.repository';

/**
 * Create a login that the seeds do not cover.
 *
 * The seeds are fixed lists and skip anything that already exists, which is
 * right for them — a seed that silently rewrote live accounts would be worse —
 * but it leaves no way to add one account to a running deployment.
 *
 * ROLE IS EXPLICIT, and deliberately not inferred from the email domain. A
 * SETTLX operator casts one of the two approvals required before escrowed funds
 * move — a settlement authority, not a staff account with a nicer view. That is
 * not something to grant because an address ends in the company domain.
 *
 *   ACCOUNT_EMAIL=x@settlx.co ACCOUNT_PASSWORD='...' ACCOUNT_ROLE=CUSTOMER \
 *     ACCOUNT_PARTY=BUYER pnpm account:create
 *
 *   ACCOUNT_EMAIL=x@settlx.co ACCOUNT_PASSWORD='...' ACCOUNT_ROLE=OPERATOR \
 *     ACCOUNT_INSTITUTION=SETTLX pnpm account:create
 *
 * The password comes from the environment, never argv — a command line is
 * visible in `ps`, in shell history, and in most CI audit trails.
 */

const repo = new DealRepository();

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}

async function main() {
  const email = req('ACCOUNT_EMAIL').trim().toLowerCase();
  const password = req('ACCOUNT_PASSWORD');
  const role = req('ACCOUNT_ROLE').toUpperCase();
  if (password.length < 12) {
    throw new Error('ACCOUNT_PASSWORD must be at least 12 characters');
  }

  // Checked through the same blind-index lookup login uses, so "already exists"
  // here means exactly "login would find it".
  if (await repo.findOperatorByEmail(email)) throw new Error(`${email} already exists as an operator`);
  if (await repo.findCustomerByEmail(email)) throw new Error(`${email} already exists as a customer`);

  const passwordHash = await hashPassword(keys(), password);

  if (role === 'OPERATOR') {
    const institution = req('ACCOUNT_INSTITUTION').toUpperCase();
    // DELUBAC remains a valid operator: it views deals and executes the fiat
    // transfer orders the platform sends it. It no longer approves settlement
    // decisions — see approvers.ts.
    if (institution !== 'SETTLX' && institution !== 'DELUBAC') {
      throw new Error("ACCOUNT_INSTITUTION must be SETTLX or DELUBAC");
    }
    // Locked by default. ACCOUNT_PERMANENT=1 opts out, for the rare case
    // where the holder chose the password themselves -- which is not what
    // this tool is normally used for.
    const temporary = process.env.ACCOUNT_PERMANENT !== '1';
    const op = await repo.createOperator(
      email, passwordHash, institution, process.env.ACCOUNT_NAME, temporary,
    );
    console.log(`created operator ${email} (${institution}) id=${op?.id}`);
    console.log(
      institution === 'SETTLX'
        ? '\nThis account holds SettlX\'s seat in the 2-of-3 escrow quorum (buyer,\n' +
          'seller, SettlX). It co-signs a release the parties have approved, or\n' +
          'breaks a deadlock together with either of them — never alone. Enroll a\n' +
          'security key on it and move MFA_ENFORCEMENT to `on`.'
        : '\nThis account is read-only. Delubac holds no escrow key and approves\n' +
          'nothing: it views deals as fiat custodian and confirms or rejects bank\n' +
          'transfers. Enroll a security key on it and move MFA_ENFORCEMENT to `on`.',
    );
    process.exit(0);
  }

  if (role === 'CUSTOMER') {
    const party = req('ACCOUNT_PARTY').toUpperCase();
    if (!['BUYER', 'SELLER', 'INSPECTOR'].includes(party)) {
      throw new Error('ACCOUNT_PARTY must be BUYER, SELLER or INSPECTOR');
    }

    // A customer's `userId` is the join to its contact record and to its
    // wallet — there is no foreign key, it is a shared-id convention (see
    // schema.ts). Reusing an existing contact's id keeps the directory and the
    // login pointing at the same person; a fresh id creates a login with no
    // directory entry, which is valid but will look orphaned in the admin view.
    const contactName = process.env.ACCOUNT_CONTACT;
    let userId: string;
    if (contactName) {
      const contact = await repo.findContactByName(contactName);
      if (!contact) throw new Error(`no contact named ${JSON.stringify(contactName)} — check the admin directory`);
      userId = contact.userId;
      console.log(`linked to contact "${contactName}" (userId ${userId})`);
    } else {
      userId = randomUUID();
      console.log(`no ACCOUNT_CONTACT given — new userId ${userId}, with no directory entry`);
    }

    const c = await repo.createCustomer({
      email, passwordHash, userId, party, displayName: process.env.ACCOUNT_NAME,
    });
    if (!c) throw new Error('insert was skipped by a conflict — the account may already exist');
    console.log(`created customer ${email} (${party}) id=${c.id}`);
    process.exit(0);
  }

  throw new Error(`ACCOUNT_ROLE must be OPERATOR or CUSTOMER, got ${JSON.stringify(role)}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
