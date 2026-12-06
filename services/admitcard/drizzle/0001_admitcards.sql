CREATE TABLE "card_candidates" (
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"name" text,
	"app_version" integer DEFAULT 0 NOT NULL,
	"photo_key" text,
	"photo_sha256" text,
	"photo_version" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "card_candidates_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "card_seats" (
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"assignment_version" integer NOT NULL,
	"seat" jsonb NOT NULL,
	CONSTRAINT "card_seats_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"inputs_hash" text NOT NULL,
	"status" text NOT NULL,
	"reason" text NOT NULL,
	"priority" text NOT NULL,
	"object_key" text,
	"sha256" text,
	"renders" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ready_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "releases" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"released_at" timestamp with time zone DEFAULT now() NOT NULL,
	"requested_by" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cards_version_uq" ON "cards" USING btree ("exam_id","candidate_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "cards_one_current_idx" ON "cards" USING btree ("exam_id","candidate_id") WHERE "cards"."status" in ('PENDING','READY');--> statement-breakpoint
CREATE INDEX "cards_pending_idx" ON "cards" USING btree ("exam_id","id") WHERE "cards"."status" = 'PENDING';