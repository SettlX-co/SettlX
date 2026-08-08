-- Multi-factor authentication. See docs/Authentication-Spec.md.
--
-- The SETTLX and DELUBAC operator accounts are the two institutions of the
-- 2-of-3 release quorum, so holding both is sufficient to propose AND cosign
-- any release or refund. Until now the only thing protecting them was an email
-- address and a password, on a login endpoint with no rate limit.

CREATE TABLE IF NOT EXISTS "authenticators" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"kind" text NOT NULL,
	"label" text,
	"credential_id" text,
	"public_key" text,
	-- A hardware key's signature counter must never decrease. A decrease means
	-- the credential has been cloned, so it is checked on every use.
	"counter" integer DEFAULT 0 NOT NULL,
	"transports" jsonb,
	-- TOTP shared secret, encrypted at rest under the subject's user key. In
	-- plaintext this column would make the second factor forgeable from a
	-- database dump, which is most of the point of having one.
	"secret" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone
);--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "authenticators_credential_id_key"
	ON "authenticators" ("credential_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "authenticators_subject_idx"
	ON "authenticators" ("subject_id");--> statement-breakpoint

ALTER TABLE "authenticators" ADD CONSTRAINT "authenticators_kind_check"
	CHECK ("kind" IN ('WEBAUTHN', 'TOTP'));--> statement-breakpoint
-- Each kind must carry the material it needs; a row with neither is a factor
-- that can never be satisfied, which would silently lock an account out.
ALTER TABLE "authenticators" ADD CONSTRAINT "authenticators_material_check"
	CHECK (
		("kind" = 'WEBAUTHN' AND "credential_id" IS NOT NULL AND "public_key" IS NOT NULL)
		OR ("kind" = 'TOTP' AND "secret" IS NOT NULL)
	);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "recovery_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_id" uuid NOT NULL,
	"code_hash" text NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "recovery_codes_subject_idx"
	ON "recovery_codes" ("subject_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "auth_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_id" uuid,
	"challenge" text NOT NULL,
	"purpose" text NOT NULL,
	-- For STEP_UP: the canonical action this ceremony authorises. Binding it
	-- here is what stops a challenge completed for one action being presented
	-- for another.
	"action" text,
	"consumed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint

-- Unique, so consuming a challenge is a single atomic UPDATE ... WHERE
-- consumed_at IS NULL rather than a read-then-write that can race.
CREATE UNIQUE INDEX IF NOT EXISTS "auth_challenges_challenge_key"
	ON "auth_challenges" ("challenge");--> statement-breakpoint

ALTER TABLE "auth_challenges" ADD CONSTRAINT "auth_challenges_purpose_check"
	CHECK ("purpose" IN ('REGISTER', 'LOGIN', 'STEP_UP'));
