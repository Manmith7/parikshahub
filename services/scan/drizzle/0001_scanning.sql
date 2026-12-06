CREATE TABLE "attendance" (
	"exam_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"roll_number" text NOT NULL,
	"status" text NOT NULL,
	"device_seq" integer NOT NULL,
	"marked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attendance_exam_id_centre_id_shift_roll_number_pk" PRIMARY KEY("exam_id","centre_id","shift","roll_number")
);
--> statement-breakpoint
CREATE TABLE "attendance_batches" (
	"exam_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"device_seq" integer NOT NULL,
	"marks" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_batches_exam_id_centre_id_shift_device_seq_pk" PRIMARY KEY("exam_id","centre_id","shift","device_seq")
);
--> statement-breakpoint
CREATE TABLE "batch_sheets" (
	"exam_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"sha256" text NOT NULL,
	"bytes" integer NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	CONSTRAINT "batch_sheets_exam_id_batch_id_sheet_id_pk" PRIMARY KEY("exam_id","batch_id","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"exam_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"hub_id" text NOT NULL,
	"manifest_hash" text NOT NULL,
	"sheet_count" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "batches_exam_id_batch_id_pk" PRIMARY KEY("exam_id","batch_id")
);
--> statement-breakpoint
CREATE TABLE "roster" (
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"roll_number" text NOT NULL,
	"centre_id" text NOT NULL,
	"district" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"assignment_version" integer NOT NULL,
	CONSTRAINT "roster_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"exam_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"sha256" text NOT NULL,
	"image_key" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"first_batch_id" text NOT NULL,
	"status" text NOT NULL,
	"roll_number" text,
	"candidate_id" uuid,
	"answers" text,
	"unsure" integer[],
	"reviewed" integer DEFAULT 0 NOT NULL,
	"flag_reason" text,
	"duplicate_puts" integer DEFAULT 0 NOT NULL,
	"review_lease_until" timestamp with time zone,
	"reviewed_by" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "sheets_exam_id_sheet_id_pk" PRIMARY KEY("exam_id","sheet_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "roster_roll_uq" ON "roster" USING btree ("exam_id","roll_number");--> statement-breakpoint
CREATE INDEX "roster_place_idx" ON "roster" USING btree ("exam_id","district","shift");--> statement-breakpoint
CREATE UNIQUE INDEX "sheets_one_accepted_idx" ON "sheets" USING btree ("exam_id","candidate_id") WHERE "sheets"."status" = 'ACCEPTED';--> statement-breakpoint
CREATE INDEX "sheets_status_idx" ON "sheets" USING btree ("exam_id","status");--> statement-breakpoint
CREATE INDEX "sheets_roll_idx" ON "sheets" USING btree ("exam_id","roll_number");