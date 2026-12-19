-- Attribution is written at creation and is immutable (AGENTS.md section 6, rule 3).
-- DELETE stays allowed (cascade from opportunity/contact, LGPD erasure).
CREATE OR REPLACE FUNCTION attributions_block_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'attributions are immutable (id=%)', OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS attributions_immutable ON attributions;
--> statement-breakpoint
CREATE TRIGGER attributions_immutable
  BEFORE UPDATE ON attributions
  FOR EACH ROW EXECUTE FUNCTION attributions_block_update();
