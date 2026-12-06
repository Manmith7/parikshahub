CREATE TABLE "objection_fees" (
	"objection_id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"paid_order_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"objection_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"gateway_payment_id" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_refund_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "refunds_objection_id_unique" UNIQUE("objection_id")
);
--> statement-breakpoint
CREATE INDEX "objection_fees_candidate_idx" ON "objection_fees" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "refunds_exam_status_idx" ON "refunds" USING btree ("exam_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_one_objection_charge_idx" ON "ledger" USING btree ("exam_id","ref") WHERE "ledger"."kind" = 'OBJECTION_CHARGE';--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_one_objection_refund_idx" ON "ledger" USING btree ("exam_id","ref") WHERE "ledger"."kind" = 'OBJECTION_REFUND';