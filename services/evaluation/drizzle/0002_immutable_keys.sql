-- Published answer keys and normalisation versions are facts: a correction is a new
-- version, never an edit. Any UPDATE or DELETE is rejected by the database itself.
CREATE FUNCTION ph_reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: publish a new version instead', TG_TABLE_NAME;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER answer_keys_append_only BEFORE UPDATE OR DELETE ON answer_keys
  FOR EACH ROW EXECUTE FUNCTION ph_reject_change();
--> statement-breakpoint
CREATE TRIGGER normalisation_versions_append_only BEFORE UPDATE OR DELETE ON normalisation_versions
  FOR EACH ROW EXECUTE FUNCTION ph_reject_change();
--> statement-breakpoint
CREATE TRIGGER normalised_marks_append_only BEFORE UPDATE OR DELETE ON normalised_marks
  FOR EACH ROW EXECUTE FUNCTION ph_reject_change();
