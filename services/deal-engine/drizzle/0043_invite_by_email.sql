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
