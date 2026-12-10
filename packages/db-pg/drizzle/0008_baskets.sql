CREATE TABLE "basket_items" (
	"id" text PRIMARY KEY NOT NULL,
	"basket_id" text NOT NULL,
	"product_id" text NOT NULL,
	"quantity" integer NOT NULL,
	"device_id" text DEFAULT 'local' NOT NULL,
	"branch_id" text DEFAULT 'main' NOT NULL,
	"is_deleted" boolean DEFAULT false NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "baskets" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"barcode" text NOT NULL,
	"packing_charge" double precision DEFAULT 0 NOT NULL,
	"created_by" text,
	"device_id" text DEFAULT 'local' NOT NULL,
	"branch_id" text DEFAULT 'main' NOT NULL,
	"is_deleted" boolean DEFAULT false NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_basket_items_basket" ON "basket_items" USING btree ("basket_id");--> statement-breakpoint
CREATE INDEX "idx_baskets_barcode" ON "baskets" USING btree ("barcode");--> statement-breakpoint
-- Same as every other table on Supabase (src/enable-rls.ts): no public REST access.
ALTER TABLE "baskets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "basket_items" ENABLE ROW LEVEL SECURITY;
