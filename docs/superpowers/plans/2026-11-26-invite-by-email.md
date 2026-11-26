# Invite by email Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. The spec `docs/superpowers/specs/2026-11-26-invite-by-email-design.md` governs (decisions D1-D10).

**Goal:** A buyer or trader invites a counterparty by email; SettlX emails the invitation through Resend; the invitee registers and lands on the deal that waits for them.

**Architecture:** A sealed database outbox plus a send pass (Resend HTTPS API, or a capture mode for the devnet e2e) in `services/deal-engine/src/mail/`. The existing seller invite (`repo.inviteSeller`, `seller_invites`) is generalised to a role and to a lifecycle. New routes under `/v1/counterparties/*`. The web picker takes an email.

**Tech Stack:** TypeScript, Fastify, Drizzle (Postgres, sealed columns via `sealRow`/`openRow`, blind index `blindIndex`), the deal-engine's existing test runner, React web app with 5 locales.

## Global Constraints

- Branch `invite-by-email` in D:/Sermium/SettlX-rc. Never push; never stage anything but the exact paths of the task; no Claude attribution in commit messages.
- Never touch D:\Frontend\RWA-Experts. Never print secrets or key files.
- Plain addresses are never written to logs, the audit trail or error messages; they live only in sealed columns.
- The next migration number is 0043 (`services/deal-engine/drizzle/0043_invite_by_email.sql`, with the matching entry the project's migration journal needs; follow how 0042 was added).
- Web: build with `SETTLX_BASE=app`, typecheck with `npx tsc -b` in apps/web. Locale files are CRLF and hand-formatted: edit in place, add every key to `en fr zh uk ru`.
- Error codes are registered in the project's error-code coverage test (`error-code-coverage.test.ts`): add each new code the way existing ones are.
- Existing behaviour that must keep working: `POST /v1/sellers/invite`, `GET /v1/sellers/invite/:token`, `POST /v1/sellers/register`, `GET /v1/contacts` and its mode visibility (`contactsVisibleTo`), the secure-invite rules (`forMode`, `secureInvitePending`).

---

### Task 1: Mail sender and outbox

**Files:** create `services/deal-engine/src/mail/sender.ts`, `outbox.ts`, `templates/invite.ts`, tests beside them; create migration 0043 (table `outbound_emails` only here); modify `db/schema.ts`; start the pass where the other background passes start in `server.ts` (next to `startRails`).

**Interfaces produced:**
- `interface MailSender { send(m: { to: string; subject: string; text: string; html: string }): Promise<void> }` throwing on a refusal or network error.
- `mailConfig(env): { transport: 'resend' | 'capture' | 'none'; apiKey?: string; from: string }` (`none` when there is neither `RESEND_API_KEY` nor `MAIL_TRANSPORT=capture`; `from` from `MAIL_FROM`, default `SettlX <no-reply@settlx.co>`).
- `resendSender(cfg, fetchImpl = fetch): MailSender` posting `{from,to:[to],subject,text,html}` to `https://api.resend.com/emails` with `Authorization: Bearer <key>`; a non-2xx throws an error whose message has the status and Resend's error name but never the key or the address.
- `captureSender(): MailSender` that does nothing (the outbox row is the capture).
- `enqueueEmail(repo, { kind: string; to: string; subject: string; text: string; html: string; dedupeKey?: string }): Promise<string>` returning the outbox id; a repeated `dedupeKey` returns the existing id without a second row.
- `runOutboxPass(repo, sender, now?): Promise<{ sent: number; failed: number; gaveUp: number }>`; rows are PENDING, SENT, FAILED (retry) or DEAD after 8 attempts; backoff 1 min, 5 min, 30 min, 2 h, then 6 h; a `none` transport leaves rows PENDING and sends nothing; `capture` marks them SENT.
- `readCaptured(repo, kind?)` (test and e2e helper) returning the opened rows.
- `inviteEmail({ inviterName, role, dealRef, link, expiresAt }): { subject; text; html }` per D4: English, inviter name and every value HTML-escaped, no amounts.
- `outbound_emails` columns: id uuid pk, kind text, to_email sealed, subject sealed, text_body sealed, html_body sealed, dedupe_key text unique nullable, status text default PENDING, attempts int default 0, next_attempt_at timestamptz default now(), sent_at nullable, last_error text nullable (no address in it), created_at.

**Tests (write first):** the sender posts the right body and bearer header against a fake fetch, and a 422 and a network error both throw without the key or address in the message; `enqueueEmail` dedupes; a pass sends, retries with the backoff schedule, and goes DEAD at 8; `none` sends nothing; `capture` marks SENT and `readCaptured` opens the sealed row; the template escapes `<script>` in the inviter name and contains the reference and the expiry and no amount.

- [ ] Write the tests, see them fail; implement; run the deal-engine tests for `mail/` and the full `tsc --noEmit`; commit "The engine queues email in a sealed outbox and sends it through Resend, retrying with backoff, with a capture mode for the devnet".

### Task 2: The invitation domain

**Files:** modify `deal.repository.ts` (`inviteSeller` generalised, new methods), `db/schema.ts` and migration 0043 (the `seller_invites` columns), `server.ts` or a new `counterparties/routes.ts` registered from it; tests `deal.repository.invites.test.ts` and a route test.

**Interfaces consumed:** Task 1's `enqueueEmail`, `inviteEmail`.

**Interfaces produced:**
- Migration adds to `seller_invites`: `role text not null default 'SELLER'`, `deal_ref text`, `email_queued_at timestamptz`, `resend_count int not null default 0`, `last_sent_at timestamptz`; status values PENDING, ACCEPTED, EXPIRED, REVOKED.
- `repo.inviteCounterparty({ email, name, role, invitedBy, forMode?, productTypes? })`: as `inviteSeller`, but the contact role and the later customer `party` are `role`; an existing row for this email by the same inviter is reused in place (new token, expiry, status PENDING if it was EXPIRED or REVOKED); an existing account (customer or operator) or another inviter's invitation throws `CounterpartyNotInvitable`; enforces 20 invitations per inviter per rolling 24 h with `InviteRateLimited`.
- `repo.lookupCounterparty(viewerUserId, email)`: `{ kind: 'contact', contact } | { kind: 'invitable' } | { kind: 'refused' }`; `contact` only when the email belongs to a contact the viewer sees by the same visibility rule as `GET /v1/contacts` (reuse `contactsVisibleTo`; do not reimplement it); a pending invitation by this viewer returns `contact` with `registered: false`.
- `repo.resendInvite(inviterUserId, inviteeUserId)`: new token, old voided, once per 24 h, at most 3 times, expiry re-extended, returns `{ token, ... }`; errors `INVITE_RESEND_TOO_SOON`, `INVITE_RESEND_LIMIT`, `INVITE_NOT_FOUND`.
- `repo.acceptInvite(token, passwordHash, rails)` generalised: customer `party` = invite role, `rails` default CRYPTO, returns `{ email, userId, party, dealId? }`; marks ACCEPTED and writes `COUNTERPARTY_REGISTERED`.
- Routes: `POST /v1/counterparties/lookup {email, role}` (rate limited like login), `POST /v1/counterparties/invite {email,name,role,productTypes?}` (SELLER needs `actsAs(u,'BUYER')` as today; role BUYER needs the caller to be a trader, else 403 `ONLY_TRADERS_INVITE_BUYERS`), `POST /v1/counterparties/invite/:userId/resend`, `POST /v1/counterparties/invite/view {token}` (returns `{ email, name, inviterName, role, dealRef? }`; the token never in a URL, the old GET token views are removed), `POST /v1/counterparties/accept {token,password,rails?}` returning the session exactly like `/v1/auth/register` (`completeLogin`). The old seller routes stay and delegate: `POST /v1/sellers/invite` = role SELLER (response `userId,name,email,emailQueued`, no link), `POST /v1/sellers/register` delegates to accept and now also returns the session.
- The invite route returns `{ userId, name, email, emailQueued }` and never the link (the invitee's credential), except as `devLink` under `MAIL_TRANSPORT=capture`; the email is queued by Task 3.
- Audit events `COUNTERPARTY_INVITED`, `COUNTERPARTY_INVITE_RESENT`, `COUNTERPARTY_REGISTERED` via the platform log writer used for party money events, payload with inviter, invitee user id and a digest of the email only.

**Tests (first):** role rules (a buyer may invite a seller, only a trader may invite a buyer, a plain seller may not); an email of an existing customer, an operator, or another inviter's pending invitation is `CounterpartyNotInvitable` with one identical message; lookup returns a visible contact for an exact email (case-insensitive), `invitable` for an unknown address, `refused` for one owned by an account the viewer cannot see; same-inviter reuse; the 21st invitation in 24 h is refused; resend limits; accept creates the customer with the right party and rails and returns a session; the old routes still behave; no plain email in any audit row.

- [ ] Tests, implement, `tsc --noEmit`, the deal-engine suite for touched areas; commit "A buyer or trader can invite a counterparty of either role, the invitation has a lifecycle, and accepting it signs the invitee in".

### Task 3: Queue the invitation email when the deal exists

**Files:** the deal creation path in `server.ts` (and `deal.service.ts` if it is the place), the resend route from Task 2; tests.

**Rules:** when a deal is created whose other party is a contact with a PENDING invitation whose `email_queued_at` is null, enqueue one `inviteEmail` (`dedupeKey: 'invite:<inviteId>:<n>'` with n = `resend_count`), set `deal_ref` and `email_queued_at`. The inviter's display name comes from the customer row (fall back to "A SettlX customer"). A later deal to the same pending person queues nothing. The resend route queues an email too (it reuses the stored `deal_ref`, or the most recent deal reference naming that contact when none). A deal that fails to create queues nothing; the b2b purchase and the SecureX relay opt out of the hook in `create` and queue after their last step that can abandon the deal (the link, the chain call), before their audit write. An invitation no deal can name before registration (every BUYER invitation, and a secure inviter's SELLER, whose deal is refused as SECURE_PENDING_FOR_SELLER) is emailed at invite time without a reference; a plain SELLER's waits for the deal. A resend or re-invite queues at once, naming the stored reference, else the latest live deal (not cancelled, not a relay orphan), else none. The link is `APP_ORIGIN/register#token=…`. The response of the deal-creation route is unchanged. The deal view for the inviter gains `counterpartyInvite: { status, resendAvailableAt?, resendsLeft }` only for the inviter and only while PENDING or EXPIRED.

**Tests (first):** creating a deal to a pending invitee queues exactly one email with the reference; a second deal queues none; a refused creation queues none; resend queues a new one and voids the old link; an expired invite shows in the view and can be resent; the invitee never sees the inviter's mode beyond what the contact view already shows.

- [ ] Tests, implement, run; commit "The invitation email goes out when the first deal naming the invitee exists, and can be resent".

### Task 4: The web side

**Files:** `apps/web/src/Deals.tsx` (and the counterparty picker component it uses), `api.ts` (`lookupCounterparty`, `inviteCounterparty`, `resendInvite`, `getInvite`, `acceptInvite`), the register page that reads `?token=`, `DealDetail.tsx` (waiting counterparty with Resend), locales `en fr zh uk ru`.

**Behaviour (spec D2, D6, D7):** typing an email in the counterparty picker calls lookup (debounced, valid email only): a contact is selected; `invitable` shows "Invite <email> by email" opening the invite modal prefilled (name required, role SELLER for a buyer inviting a seller, SELLER or BUYER for a trader with a choice labelled by what the trader is doing: "supplier" or "end buyer"); `refused` shows the `COUNTERPARTY_NOT_INVITABLE` message. The modal never says to share a link; it says the invitation was emailed (`emailQueued: true`: a BUYER invitee, a secure inviter's seller, a re-invite) or will be emailed when the deal is created (a plain seller) (the invite and resend responses never carry the link; a copy-link shows only when the engine is in capture mode, from the `devLink` field present only when `MAIL_TRANSPORT=capture`). The register-invite page reads the token from the fragment (`#token=`, falling back to `?token=`), fetches `POST /v1/counterparties/invite/view`, shows the inviter's name, the role and the deal reference when there is one, asks for a password and rails, signs in and navigates to the deal (or home when none). A waiting counterparty shows "invited, waiting" with a Resend button, disabled with the next availability time when too soon, both on the deal page and in the inviter's counterparty/contact list: an end buyer has no deal, so the list is where their invitation is resent.

- [ ] Typecheck `npx tsc -b`, build with `SETTLX_BASE=app`, check every new locale key exists in all five files; check the flow in the browser against a local or devnet build if reachable, else with the component tests the app has; commit "The deal's counterparty picker takes an email and invites the person, and the invitation page signs them in".

### Task 5: E2E, docs and devnet deploy

**Files:** `services/deal-engine/src/e2e-invites.ts` (new, patterned on `e2e-loans.ts` helpers), `docs/Technical Architecture.md`, `api-specification.md`, `domain-model.md`, `docs/Mainnet-Readiness.md` (a new row: Resend sender domain verified with SPF and DKIM, key stored outside the repo), the runbook if one lists env variables.

**Scenario:** with `MAIL_TRANSPORT=capture`, a buyer invites a seller by email, creates the deal, the outbox holds one email with the reference, the link (`#token=`) registers the seller who lands signed in with the deal visible, a trader invites an end buyer and the outbox holds one email at once without a reference (no deal can name them yet), and the link registers them, a resend voids the old link, a second inviter cannot take an invited address, a non-trader cannot invite a buyer, the 21st invitation is refused.

- [ ] Run the e2e on the devnet host (deploy by `git archive | tar` as before; compare `find` against `git ls-files`; apply migration 0043; set `MAIL_TRANSPORT=capture` until the user supplies the Resend key and the verified sender, then `RESEND_API_KEY` and `MAIL_FROM`), update the docs; commit "The invite-by-email flow has an end-to-end scenario and its documents".
