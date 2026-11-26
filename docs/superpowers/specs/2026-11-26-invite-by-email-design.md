# Invite a counterparty by email

Date: 2026-11-26. Status: design approved by the user in chat ("ok"). Sender address assumed `no-reply@settlx.co` until the user says otherwise.

## Goal

A buyer or a trader creating a deal can type the email of a counterparty who is not on SettlX. SettlX emails an invitation, the person registers, and the deal that was created for them is waiting for them. A trader can do the same for an end buyer.

## What exists today

`POST /v1/sellers/invite` (server.ts) calls `repo.inviteSeller`: it provisions a wallet, creates the contact (role SELLER) and a single-use 7-day token stored as a digest (`seller_invites`, one row per email, `email_bidx` unique). Nothing is emailed: the link is logged and returned to the inviter. `POST /v1/sellers/register` sets a password and the invitee must then log in by hand. The invitee is always a SELLER. `GET /v1/contacts` shows a customer only the contacts of their own mode (`contactsVisibleTo`), plus the sellers they invited; an invitee not yet registered shows as `registered: false`.

## Decisions

- D1. **The deal exists at once.** The inviter creates the deal with the invited contact as the other party, as today; the deal waits until the invitee registers and acts. The invitation can be resent while it waits.
- D2. **Typing an email in the picker.** A match among the contacts the inviter can already see is selected, with no invitation. No match offers "invite by email" (name and email). An address owned by an account the inviter cannot see is refused with `COUNTERPARTY_NOT_INVITABLE` ("this address cannot be invited"); the signup page already says an account exists for an address, so nothing new leaks. Lookup is rate limited.
- D3. **Roles.** One route, `POST /v1/counterparties/invite {email, name, role: 'SELLER' | 'BUYER', productTypes?}`. A buyer or a trader may invite a SELLER (a seller, or a supplier). Only a trader may invite a BUYER. `POST /v1/sellers/invite` stays as an alias for role SELLER and returns `userId, name, email, emailQueued`. No invite or resend reply carries the link: it is the invitee's credential and goes to them by email; only under `MAIL_TRANSPORT=capture` (the devnet) do the replies carry it, as `devLink`. Trader status on an invited seller is still granted by an operator.
- D4. **The email.** Subject and body say "<inviter's display name> invited you to deal on SettlX", the deal reference, the role the invitee will have (seller or buyer), a Register button (link `APP_ORIGIN/register?token=…`) and the expiry (7 days). No amounts, goods or terms. It is sent once the first deal naming the pending contact exists (the reference is not known earlier), as a single outstanding invitation: a later deal to the same pending person sends no further email; Resend does. An invitation no deal can name before the invitee registers (a BUYER, i.e. a trader's end buyer, and a secure inviter's SELLER, whose deal waits as `SECURE_PENDING_FOR_SELLER`) is emailed at invite time without the reference line; so is a resend when no deal names the invitee yet.
- D5. **Delivery.** Resend's HTTPS API (`POST https://api.resend.com/emails`, bearer key) through `fetch`, no new dependency. Config: `RESEND_API_KEY`, `MAIL_FROM`, and `MAIL_TRANSPORT=capture` for devnet e2e (the message is stored and marked sent, never posted). Messages go through a database outbox (`outbound_emails`): the address and the body are sealed like other personal data, a background pass sends with retries (backoff, give up after 8 attempts and log `EMAIL_FAILED` to the platform log without the address), so a Resend outage loses nothing. With neither a key nor capture mode the engine runs but queues: the invite route still succeeds and returns `emailQueued: true`.
- D6. **The invitee's side.** The link opens the register page, which shows who invited them and the deal reference (from `GET /v1/counterparties/invite/:token`, no amounts), asks for a password and the rails (fiat, crypto or both, default crypto, like signup), and signs them in at once (the same session as self-registration) and lands them on the deal. `POST /v1/sellers/register` keeps working and, like the new accept route, now returns a session. They still accept the deal as any counterparty does. The customer's `party` is the invited role.
- D7. **Lifecycle.** `seller_invites` gains `role`, `deal_ref`, `email_queued_at`, `resend_count`, `last_sent_at`, and statuses PENDING, ACCEPTED, EXPIRED, REVOKED. `POST /v1/counterparties/invite/:userId/resend` (the inviter only): issues a new token, voids the old, at most once per 24 hours and 3 times in all, and re-extends the expiry to 7 days. An expired invitation is resent the same way. An email that already has an invitation row (the `email_bidx` is unique) is reused in place when it is the same inviter, and refused with `COUNTERPARTY_NOT_INVITABLE` when it is another inviter's pending invitation.
- D8. **Limits.** At most 20 new invitations per inviter per rolling 24 hours (`INVITE_RATE_LIMITED`, 429). Email format is checked. Audit events `COUNTERPARTY_INVITED`, `COUNTERPARTY_INVITE_RESENT`, `COUNTERPARTY_REGISTERED` carry the inviter, the invitee's user id and a digest of the email, never the plain address.
- D9. **Privacy.** The email and its body are only in the sealed outbox and the sealed invite row. The register page reveals the invitee's own email and the inviter's display name to the holder of the token, nothing else.
- D10. **Out of scope.** Reminder emails, inviting an existing account's second contact, bulk invitations, an operator inbox for bounces (Resend's dashboard has them), granting trader status automatically.

## Components

1. `src/mail/`: `sender.ts` (the `MailSender` interface, `resendSender`, `captureSender`, `mailConfig`), `outbox.ts` (enqueue and the send pass over `outbound_emails`), `templates/invite.ts` (subject, text and html, every value escaped; English only, the inviter's locale is not the invitee's).
2. Migration `0043_invite_by_email.sql`: `outbound_emails` and the new `seller_invites` columns.
3. Repository: `inviteCounterparty`, `lookupCounterparty`, `resendInvite`, `inviteCapOk`, `markInviteEmailQueued`, `acceptInvite` generalised.
4. Routes in `server.ts` (or a `counterparties/routes.ts` registered from it): lookup, invite, resend, token view, accept.
5. Hook: deal creation naming a pending contact enqueues the invitation email once.
6. Web: the picker's email entry, the invite modal for a role, the register-invite page, the Resend control on a waiting counterparty, locales in `en fr zh uk ru`.
7. Devnet e2e scenario and the docs.
