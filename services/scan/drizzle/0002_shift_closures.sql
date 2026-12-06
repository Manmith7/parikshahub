CREATE TABLE "shift_closures" (
	"exam_id" text NOT NULL,
	"shift" integer NOT NULL,
	"accepted_count" integer NOT NULL,
	"closed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shift_closures_exam_id_shift_pk" PRIMARY KEY("exam_id","shift")
);
