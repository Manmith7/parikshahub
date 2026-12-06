CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"claimed" text NOT NULL,
	"key_version" integer NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"order_id" uuid,
	"paid_at" timestamp with time zone,
	"decided_key_version" integer,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "objections_one_per_question_uq" ON "objections" USING btree ("exam_id","candidate_id","question");--> statement-breakpoint
CREATE INDEX "objections_shift_status_idx" ON "objections" USING btree ("exam_id","shift","status");