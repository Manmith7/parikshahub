CREATE TABLE "fee_accounts" (
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"status" text NOT NULL,
	"cleared_order_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fee_accounts_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "gateway_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"order_id" uuid,
	"source" text NOT NULL,
	"gateway_event_id" text,
	"event" text NOT NULL,
	"outcome" text NOT NULL,
	"payload" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"order_id" uuid NOT NULL,
	"ref" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"ref" text DEFAULT '' NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_order_id" text,
	"gateway_payment_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_gateway_order_id_unique" UNIQUE("gateway_order_id")
);
--> statement-breakpoint
CREATE INDEX "gateway_events_order_idx" ON "gateway_events" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_one_fee_charge_idx" ON "ledger" USING btree ("exam_id","candidate_id") WHERE "ledger"."kind" = 'FEE_CHARGE';--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_order_kind_idx" ON "ledger" USING btree ("order_id","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_one_live_idx" ON "orders" USING btree ("exam_id","candidate_id","purpose","ref") WHERE "orders"."status" in ('CREATED','PENDING','UNKNOWN','SUCCEEDED');--> statement-breakpoint
CREATE INDEX "orders_candidate_idx" ON "orders" USING btree ("exam_id","candidate_id");