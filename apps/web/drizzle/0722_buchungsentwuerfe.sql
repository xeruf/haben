CREATE TABLE "booking_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"date" date,
	"description" text NOT NULL,
	"lines" jsonb NOT NULL,
	"partner_number" integer,
	"version" integer DEFAULT 1 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "booking_drafts_kind" CHECK ("booking_drafts"."kind" in ('umbuchung', 'eroeffnung')),
	CONSTRAINT "booking_drafts_lines" CHECK (jsonb_typeof("booking_drafts"."lines") = 'array')
);
--> statement-breakpoint
CREATE INDEX "booking_drafts_date" ON "booking_drafts" USING btree ("date");