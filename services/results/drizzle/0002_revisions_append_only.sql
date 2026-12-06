-- A published result never changes silently (invariant 7): revisions are append-only.
-- The only update allowed is the one-way STAGED -> PUBLISHED transition at publish time.
CREATE FUNCTION ph_revision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'revisions are append-only: publish a new revision instead';
  END IF;
  IF OLD.status = 'STAGED' AND NEW.status = 'PUBLISHED'
     AND (OLD.exam_id, OLD.rev_no, OLD.norm_version_id, OLD.publish_at, OLD.reason, OLD.content_hash, OLD.object_key, OLD.count)
       IS NOT DISTINCT FROM (NEW.exam_id, NEW.rev_no, NEW.norm_version_id, NEW.publish_at, NEW.reason, NEW.content_hash, NEW.object_key, NEW.count) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'revisions are append-only: publish a new revision instead';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER revisions_append_only BEFORE UPDATE OR DELETE ON revisions
  FOR EACH ROW EXECUTE FUNCTION ph_revision_guard();
