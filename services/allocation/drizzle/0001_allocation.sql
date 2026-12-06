CREATE TABLE "candidates" (
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"submitted_at" text NOT NULL,
	"district_prefs" text[] NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"app_version" integer NOT NULL,
	CONSTRAINT "candidates_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"exam_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"name" text NOT NULL,
	"district" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "centres_exam_id_centre_id_pk" PRIMARY KEY("exam_id","centre_id")
);
--> statement-breakpoint
CREATE TABLE "fee_clearances" (
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"mode" text NOT NULL,
	"cleared_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fee_clearances_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"input_hash" text,
	"output_hash" text,
	"stats" jsonb,
	"error" text,
	"fault" text,
	"requested_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "seat_assignments" (
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"seat_id" bigint NOT NULL,
	"version" integer NOT NULL,
	"reason" text NOT NULL,
	"preference_rank" integer NOT NULL,
	"run_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seat_assignments_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "seat_assignments_seat_uq" UNIQUE("seat_id")
);
--> statement-breakpoint
CREATE TABLE "seats" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	"scribe_room" boolean NOT NULL,
	CONSTRAINT "seats_position_uq" UNIQUE("exam_id","centre_id","shift","seat_no")
);
--> statement-breakpoint
ALTER TABLE "seat_assignments" ADD CONSTRAINT "seat_assignments_seat_id_seats_id_fk" FOREIGN KEY ("seat_id") REFERENCES "public"."seats"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_exam_idx" ON "runs" USING btree ("exam_id","created_at");