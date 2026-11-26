-- Invite by email (docs/superpowers/specs/2026-11-26-invite-by-email-design.md). The engine's outbound email queue:
-- the address, subject and both bodies are sealed (crypto/schema-map.ts, global scope); last_error never holds an
-- address. dedupe_key makes a repeated enqueue return the same row. The seller_invites columns of the same feature
-- are added to this file by the invitation domain, not a second migration.
CREATE TABLE outbound_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  to_email text NOT NULL,
  subject text NOT NULL,
  text_body text NOT NULL,
  html_body text NOT NULL,
  dedupe_key text UNIQUE,
  status text NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX outbound_emails_due_idx ON outbound_emails (next_attempt_at) WHERE status IN ('PENDING', 'FAILED', 'SENDING');
--> statement-breakpoint
-- The invitation domain: an invitation has a role (the invitee's party once registered), the reference of the deal its
-- email names (sealed, as deals.reference is), when that email was queued, and its resends. status is PENDING,
-- ACCEPTED, EXPIRED or REVOKED; a PENDING row past expires_at reads as expired.
ALTER TABLE seller_invites ADD COLUMN role text NOT NULL DEFAULT 'SELLER';
--> statement-breakpoint
ALTER TABLE seller_invites ADD COLUMN deal_ref text;
--> statement-breakpoint
ALTER TABLE seller_invites ADD COLUMN email_queued_at timestamptz;
--> statement-breakpoint
ALTER TABLE seller_invites ADD COLUMN resend_count integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE seller_invites ADD COLUMN last_sent_at timestamptz;
--> statement-breakpoint
-- The current token, sealed, kept only until its invitation email is queued (the email is built when the first deal
-- naming the invitee exists); blanked once queued, accepted or ended.
ALTER TABLE seller_invites ADD COLUMN mail_token text;
--> statement-breakpoint
-- The daily cap counts an inviter's invitations created in the last 24 hours.
CREATE INDEX seller_invites_invited_by_created_idx ON seller_invites (invited_by, created_at);
--> statement-breakpoint
-- Contact names stop being unique: an invitee whose name another contact bears gets their own contact (before, the
-- contact insert did nothing on the clash and the invitee had none), and an inviter never learns that another contact
-- has that name. The name stays indexed for the operator tools and seeds that look a contact up by it.
DROP INDEX IF EXISTS "contacts_name_bidx_key";
--> statement-breakpoint
ALTER TABLE "contacts" DROP CONSTRAINT IF EXISTS "contacts_name_bidx_unique";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "contacts_name_bidx_idx" ON "contacts" ("name_bidx");
