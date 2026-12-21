-- Backstop against double-booking the same doctor when concurrent writers bypass the API
-- advisory lock. btree_gist is not available in PGlite, so the constraint is created only
-- when the extension can be installed (always true on PostgreSQL with contrib).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
    BEGIN
      CREATE EXTENSION IF NOT EXISTS btree_gist;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gist') THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION appointments_time_range(start_at timestamptz, duration_minutes integer)
      RETURNS tstzrange
      LANGUAGE sql
      IMMUTABLE
      PARALLEL SAFE
      AS $body$
        SELECT tstzrange(start_at, start_at + (duration_minutes * interval '1 minute'), '[)')
      $body$
    $fn$;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'appointments_no_doctor_overlap') THEN
      ALTER TABLE "appointments" ADD CONSTRAINT "appointments_no_doctor_overlap"
        EXCLUDE USING gist (
          "tenant_id" WITH =,
          "doctor_user_id" WITH =,
          appointments_time_range("scheduled_at", "duration_minutes") WITH &&
        ) WHERE ("status" IN ('scheduled', 'confirmed') AND "doctor_user_id" IS NOT NULL);
    END IF;
  END IF;
END $$;
