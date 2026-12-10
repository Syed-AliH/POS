CREATE TABLE "owner_money_entries" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"account" text NOT NULL,
	"to_account" text,
	"amount" double precision NOT NULL,
	"category" text,
	"payee" text,
	"notes" text,
	"entry_date" text NOT NULL,
	"created_by" text NOT NULL,
	"device_id" text DEFAULT 'local' NOT NULL,
	"branch_id" text DEFAULT 'main' NOT NULL,
	"is_deleted" boolean DEFAULT false NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_owner_money_entry_date" ON "owner_money_entries" USING btree ("entry_date");--> statement-breakpoint
-- The owner's finances must not be readable through Supabase's public REST API; every
-- other table has RLS on (src/enable-rls.ts). The API's service role bypasses it.
ALTER TABLE "owner_money_entries" ENABLE ROW LEVEL SECURITY;
