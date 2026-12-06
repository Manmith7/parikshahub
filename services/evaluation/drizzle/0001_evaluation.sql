CREATE TABLE "answer_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"stage" text NOT NULL,
	"entries" jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "normalisation_versions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"version_no" integer NOT NULL,
	"run_ids" uuid[] NOT NULL,
	"all_final" boolean NOT NULL,
	"stats" jsonb NOT NULL,
	"reason" text NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "normalised_marks" (
	"norm_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"run_id" uuid NOT NULL,
	"sheet_id" text NOT NULL,
	"raw" text NOT NULL,
	"normalised" text NOT NULL,
	CONSTRAINT "normalised_marks_norm_id_candidate_id_pk" PRIMARY KEY("norm_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "responses" (
	"exam_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"roll_number" text NOT NULL,
	"shift" integer NOT NULL,
	"answers" text NOT NULL,
	"image_key" text NOT NULL,
	"image_sha256" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "responses_exam_id_sheet_id_pk" PRIMARY KEY("exam_id","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "scoring_chunks" (
	"run_id" uuid NOT NULL,
	"chunk_no" integer NOT NULL,
	"sheet_ids" text[] NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "scoring_chunks_run_id_chunk_no_pk" PRIMARY KEY("run_id","chunk_no")
);
--> statement-breakpoint
CREATE TABLE "scoring_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"shift" integer NOT NULL,
	"key_id" uuid NOT NULL,
	"key_version" integer NOT NULL,
	"key_stage" text NOT NULL,
	"status" text NOT NULL,
	"chunk_count" integer NOT NULL,
	"sheet_count" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "sheet_scores" (
	"exam_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"sheet_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"quarters" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"invalid" integer NOT NULL,
	"dropped" integer NOT NULL,
	"outcome" text NOT NULL,
	CONSTRAINT "sheet_scores_run_id_sheet_id_pk" PRIMARY KEY("run_id","sheet_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "answer_keys_version_uq" ON "answer_keys" USING btree ("exam_id","shift","version");--> statement-breakpoint
CREATE UNIQUE INDEX "normalisation_versions_no_uq" ON "normalisation_versions" USING btree ("exam_id","version_no");--> statement-breakpoint
CREATE UNIQUE INDEX "responses_candidate_uq" ON "responses" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "responses_shift_idx" ON "responses" USING btree ("exam_id","shift","sheet_id");--> statement-breakpoint
CREATE INDEX "scoring_runs_shift_idx" ON "scoring_runs" USING btree ("exam_id","shift","created_at");--> statement-breakpoint
CREATE INDEX "sheet_scores_candidate_idx" ON "sheet_scores" USING btree ("exam_id","candidate_id");