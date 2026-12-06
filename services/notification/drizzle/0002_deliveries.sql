CREATE TABLE "deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"notification_id" uuid NOT NULL,
	"exam_id" text NOT NULL,
	"channel" text NOT NULL,
	"status" text NOT NULL,
	"to" text NOT NULL,
	"body" text NOT NULL,
	"vendor_message_id" text,
	"error" text,
	"queued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sending_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "deliveries_one_per_channel" UNIQUE("notification_id","channel")
);
--> statement-breakpoint
CREATE TABLE "recipients" (
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"roll_number" text NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"whatsapp_opt_in" boolean NOT NULL,
	"app_version" integer NOT NULL,
	CONSTRAINT "recipients_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "result_revisions" (
	"exam_id" text NOT NULL,
	"rev_no" integer NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"count" integer NOT NULL,
	"reason" text NOT NULL,
	"planned_at" timestamp with time zone,
	"planned" integer,
	CONSTRAINT "result_revisions_exam_id_rev_no_pk" PRIMARY KEY("exam_id","rev_no")
);
--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "status" text DEFAULT 'PENDING' NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "delivered_via" text;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "deliveries_vendor_idx" ON "deliveries" USING btree ("vendor_message_id");--> statement-breakpoint
CREATE INDEX "deliveries_open_idx" ON "deliveries" USING btree ("status","sent_at");--> statement-breakpoint
CREATE INDEX "recipients_roll_idx" ON "recipients" USING btree ("exam_id","roll_number");--> statement-breakpoint
CREATE INDEX "notifications_status_idx" ON "notifications" USING btree ("status");