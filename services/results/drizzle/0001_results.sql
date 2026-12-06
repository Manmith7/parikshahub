CREATE TABLE "completed_runs" (
	"exam_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"key_stage" text NOT NULL,
	"sheets" integer NOT NULL,
	CONSTRAINT "completed_runs_exam_id_run_id_pk" PRIMARY KEY("exam_id","run_id")
);
--> statement-breakpoint
CREATE TABLE "merit_entries" (
	"exam_id" text NOT NULL,
	"rev_no" integer NOT NULL,
	"candidate_id" uuid NOT NULL,
	"roll_number" text NOT NULL,
	"shift" integer NOT NULL,
	"raw" text NOT NULL,
	"normalised" text NOT NULL,
	"rank" integer NOT NULL,
	CONSTRAINT "merit_entries_exam_id_rev_no_candidate_id_pk" PRIMARY KEY("exam_id","rev_no","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "norm_versions" (
	"exam_id" text NOT NULL,
	"id" uuid NOT NULL,
	"version_no" integer NOT NULL,
	"run_ids" uuid[] NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"count" integer NOT NULL,
	"all_final" boolean NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "norm_versions_exam_id_id_pk" PRIMARY KEY("exam_id","id")
);
--> statement-breakpoint
CREATE TABLE "result_candidates" (
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"roll_number" text NOT NULL,
	"name" text NOT NULL,
	"dob" text NOT NULL,
	"app_version" integer NOT NULL,
	CONSTRAINT "result_candidates_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"exam_id" text NOT NULL,
	"rev_no" integer NOT NULL,
	"norm_version_id" uuid NOT NULL,
	"norm_version_no" integer NOT NULL,
	"status" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"content_hash" text NOT NULL,
	"object_key" text NOT NULL,
	"count" integer NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "revisions_exam_id_rev_no_pk" PRIMARY KEY("exam_id","rev_no")
);
--> statement-breakpoint
CREATE TABLE "shift_closures" (
	"exam_id" text NOT NULL,
	"shift" integer NOT NULL,
	"accepted_count" integer NOT NULL,
	CONSTRAINT "shift_closures_exam_id_shift_pk" PRIMARY KEY("exam_id","shift")
);
