ALTER TABLE "tenant_integrations" ADD CONSTRAINT "tenant_integrations_hints_last4_only" CHECK (jsonb_typeof("tenant_integrations"."secret_hints") = 'object' and not jsonb_path_exists("tenant_integrations"."secret_hints", '$.* ? (!(@.last4.type() == "string" || @.last4.type() == "null") || @.last4 like_regex "^.{5,}$")'));--> statement-breakpoint
-- A submitted form backs tenants.ai_enabled: it cannot be deleted while the tenant
-- exists. The tenant cascade (tenant row already gone) still removes it.
CREATE OR REPLACE FUNCTION onboarding_submissions_keep_submitted() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM tenants WHERE id = OLD.tenant_id) THEN
    RAISE EXCEPTION 'submitted onboarding version % cannot be deleted', OLD.version
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER onboarding_submissions_keep_submitted BEFORE DELETE ON onboarding_submissions FOR EACH ROW WHEN (OLD.status = 'submitted') EXECUTE FUNCTION onboarding_submissions_keep_submitted();
