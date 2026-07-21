ALTER TABLE "withdrawal_destinations" DROP CONSTRAINT "withdrawal_destinations_user_id_address_key";--> statement-breakpoint
ALTER TABLE "seller_invites" DROP CONSTRAINT "seller_invites_token_key";--> statement-breakpoint
ALTER TABLE "release_proposals" DROP CONSTRAINT "release_proposals_deal_id_kind_key";--> statement-breakpoint
ALTER TABLE "user_wallets" DROP CONSTRAINT "user_wallets_user_id_key";--> statement-breakpoint
ALTER TABLE "user_wallets" DROP CONSTRAINT "user_wallets_public_key_key";--> statement-breakpoint
ALTER TABLE "operators" DROP CONSTRAINT "operators_email_key";--> statement-breakpoint
ALTER TABLE "signing_keys" DROP CONSTRAINT "signing_keys_subject_deal_uniq";--> statement-breakpoint
ALTER TABLE "contacts" DROP CONSTRAINT "contacts_user_id_key";--> statement-breakpoint
ALTER TABLE "contacts" DROP CONSTRAINT "contacts_name_key";--> statement-breakpoint
ALTER TABLE "customers" DROP CONSTRAINT "customers_email_key";--> statement-breakpoint
ALTER TABLE "milestones" DROP CONSTRAINT "milestones_deal_id_seq_key";--> statement-breakpoint
ALTER TABLE "deals" DROP CONSTRAINT "deals_fee_payer_check";--> statement-breakpoint
DROP INDEX "signing_keys_acct_uniq";--> statement-breakpoint
ALTER TABLE "seller_invites" ADD CONSTRAINT "seller_invites_token_unique" UNIQUE("token");--> statement-breakpoint
ALTER TABLE "user_wallets" ADD CONSTRAINT "user_wallets_user_id_unique" UNIQUE("user_id");--> statement-breakpoint
ALTER TABLE "user_wallets" ADD CONSTRAINT "user_wallets_public_key_unique" UNIQUE("public_key");--> statement-breakpoint
ALTER TABLE "operators" ADD CONSTRAINT "operators_email_unique" UNIQUE("email");--> statement-breakpoint
ALTER TABLE "signing_keys" ADD CONSTRAINT "signing_keys_subject_id_deal_id_unique" UNIQUE("subject_id","deal_id");--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_user_id_unique" UNIQUE("user_id");--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_name_unique" UNIQUE("name");--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_email_unique" UNIQUE("email");