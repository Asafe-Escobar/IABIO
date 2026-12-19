CREATE TYPE "public"."business_segment" AS ENUM('clinic', 'real_estate', 'education', 'generic');--> statement-breakpoint
CREATE TYPE "public"."connection_test_status" AS ENUM('untested', 'ok', 'error');--> statement-breakpoint
CREATE TYPE "public"."integration_provider" AS ENUM('anthropic', 'voyage', 'transcription', 'meta', 'google_ads', 'google_calendar');--> statement-breakpoint
CREATE TYPE "public"."mcp_tool_mode" AS ENUM('read', 'action');--> statement-breakpoint
CREATE TYPE "public"."onboarding_status" AS ENUM('draft', 'submitted');--> statement-breakpoint
CREATE TABLE "mcp_server_tools" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"server_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"input_schema" jsonb,
	"mode" "mcp_tool_mode" DEFAULT 'action' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"available" boolean DEFAULT true NOT NULL,
	"enabled_by" uuid,
	"enabled_at" timestamp with time zone,
	"discovered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_server_tools_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "mcp_server_tools_name_format" CHECK ("mcp_server_tools"."name" ~ '^[a-zA-Z0-9_-]{1,64}$'),
	CONSTRAINT "mcp_server_tools_enabled_available" CHECK (not "mcp_server_tools"."enabled" or "mcp_server_tools"."available"),
	CONSTRAINT "mcp_server_tools_enabled_has_who" CHECK (not "mcp_server_tools"."enabled" or ("mcp_server_tools"."enabled_by" is not null and "mcp_server_tools"."enabled_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "mcp_servers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"description" text,
	"token_ciphertext" text,
	"token_last4" text,
	"token_updated_at" timestamp with time zone,
	"enabled" boolean DEFAULT false NOT NULL,
	"last_test_status" "connection_test_status" DEFAULT 'untested' NOT NULL,
	"last_tested_at" timestamp with time zone,
	"last_test_error" text,
	"last_discovered_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_servers_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "mcp_servers_name_not_empty" CHECK (length(btrim("mcp_servers"."name")) between 1 and 100),
	CONSTRAINT "mcp_servers_url_https" CHECK ("mcp_servers"."url" ~ '^https://[^/?#\s]+' and length("mcp_servers"."url") <= 2000),
	CONSTRAINT "mcp_servers_token_format" CHECK ("mcp_servers"."token_ciphertext" is null or "mcp_servers"."token_ciphertext" ~ '^v1\.[0-9a-f]{8}\.'),
	CONSTRAINT "mcp_servers_token_hint_needs_token" CHECK ("mcp_servers"."token_ciphertext" is not null or ("mcp_servers"."token_last4" is null and "mcp_servers"."token_updated_at" is null)),
	CONSTRAINT "mcp_servers_token_last4_len" CHECK ("mcp_servers"."token_last4" is null or length("mcp_servers"."token_last4") = 4),
	CONSTRAINT "mcp_servers_test_fields" CHECK ("mcp_servers"."last_test_status" = 'untested' or ("mcp_servers"."last_tested_at" is not null and ("mcp_servers"."last_test_status" = 'ok' or "mcp_servers"."last_test_error" is not null)))
);
--> statement-breakpoint
CREATE TABLE "onboarding_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"status" "onboarding_status" DEFAULT 'draft' NOT NULL,
	"version" integer,
	"form_version" integer NOT NULL,
	"segment" "business_segment",
	"answers" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" uuid,
	"submitted_by" uuid,
	"submitted_at" timestamp with time zone,
	"processed_at" timestamp with time zone,
	"processing_error" text,
	"agent_profile_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "onboarding_submissions_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "onboarding_submissions_tenant_version_key" UNIQUE("tenant_id","version"),
	CONSTRAINT "onboarding_submissions_form_version_positive" CHECK ("onboarding_submissions"."form_version" >= 1),
	CONSTRAINT "onboarding_submissions_status_fields" CHECK (("onboarding_submissions"."status" = 'draft' and "onboarding_submissions"."version" is null and "onboarding_submissions"."submitted_at" is null)
      or ("onboarding_submissions"."status" = 'submitted' and "onboarding_submissions"."version" >= 1 and "onboarding_submissions"."submitted_at" is not null
          and "onboarding_submissions"."submitted_by" is not null and "onboarding_submissions"."segment" is not null))
);
--> statement-breakpoint
CREATE TABLE "tenant_integrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"provider" "integration_provider" NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"secrets_ciphertext" text,
	"secret_hints" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_test_status" "connection_test_status" DEFAULT 'untested' NOT NULL,
	"last_tested_at" timestamp with time zone,
	"last_test_error" text,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_integrations_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "tenant_integrations_ciphertext_format" CHECK ("tenant_integrations"."secrets_ciphertext" is null or "tenant_integrations"."secrets_ciphertext" ~ '^v1\.[0-9a-f]{8}\.'),
	CONSTRAINT "tenant_integrations_hints_need_secret" CHECK ("tenant_integrations"."secrets_ciphertext" is not null or "tenant_integrations"."secret_hints" = '{}'::jsonb),
	CONSTRAINT "tenant_integrations_test_fields" CHECK ("tenant_integrations"."last_test_status" = 'untested' or ("tenant_integrations"."last_tested_at" is not null and ("tenant_integrations"."last_test_status" = 'ok' or "tenant_integrations"."last_test_error" is not null)))
);
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "ai_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_server_tools" ADD CONSTRAINT "mcp_server_tools_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_server_tools" ADD CONSTRAINT "mcp_server_tools_server_fk" FOREIGN KEY ("tenant_id","server_id") REFERENCES "public"."mcp_servers"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_server_tools" ADD CONSTRAINT "mcp_server_tools_enabled_by_fk" FOREIGN KEY ("tenant_id","enabled_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_servers" ADD CONSTRAINT "mcp_servers_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_submissions" ADD CONSTRAINT "onboarding_submissions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_submissions" ADD CONSTRAINT "onboarding_submissions_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_submissions" ADD CONSTRAINT "onboarding_submissions_submitted_by_fk" FOREIGN KEY ("tenant_id","submitted_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "onboarding_submissions" ADD CONSTRAINT "onboarding_submissions_agent_profile_version_fk" FOREIGN KEY ("tenant_id","agent_profile_version") REFERENCES "public"."agent_profiles"("tenant_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_integrations" ADD CONSTRAINT "tenant_integrations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_integrations" ADD CONSTRAINT "tenant_integrations_updated_by_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_server_tools_server_name_key" ON "mcp_server_tools" USING btree ("tenant_id","server_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_servers_tenant_name_key" ON "mcp_servers" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "onboarding_submissions_one_draft_per_tenant" ON "onboarding_submissions" USING btree ("tenant_id") WHERE "onboarding_submissions"."status" = 'draft';--> statement-breakpoint
CREATE INDEX "onboarding_submissions_tenant_submitted_idx" ON "onboarding_submissions" USING btree ("tenant_id","submitted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_integrations_tenant_provider_key" ON "tenant_integrations" USING btree ("tenant_id","provider");--> statement-breakpoint
CREATE TRIGGER onboarding_submissions_set_updated_at BEFORE UPDATE ON onboarding_submissions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER tenant_integrations_set_updated_at BEFORE UPDATE ON tenant_integrations FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER mcp_servers_set_updated_at BEFORE UPDATE ON mcp_servers FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER mcp_server_tools_set_updated_at BEFORE UPDATE ON mcp_server_tools FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
-- A submitted form is history: only the processing columns may change.
CREATE OR REPLACE FUNCTION onboarding_submissions_block_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'submitted' AND (
       NEW.status IS DISTINCT FROM OLD.status
    OR NEW.version IS DISTINCT FROM OLD.version
    OR NEW.form_version IS DISTINCT FROM OLD.form_version
    OR NEW.segment IS DISTINCT FROM OLD.segment
    OR NEW.answers IS DISTINCT FROM OLD.answers
    OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.created_by IS DISTINCT FROM OLD.created_by
    OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by
    OR NEW.submitted_at IS DISTINCT FROM OLD.submitted_at) THEN
    RAISE EXCEPTION 'onboarding submission version % is immutable: start a new draft', OLD.version
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER onboarding_submissions_immutable BEFORE UPDATE ON onboarding_submissions FOR EACH ROW EXECUTE FUNCTION onboarding_submissions_block_update();
--> statement-breakpoint
-- The AI may only be switched on after the onboarding form was submitted.
CREATE OR REPLACE FUNCTION tenants_ai_requires_onboarding() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM onboarding_submissions s WHERE s.tenant_id = NEW.id AND s.status = 'submitted'
  ) THEN
    RAISE EXCEPTION 'tenant % cannot enable the AI before submitting the onboarding form', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER tenants_ai_requires_onboarding BEFORE INSERT OR UPDATE OF ai_enabled ON tenants FOR EACH ROW WHEN (NEW.ai_enabled) EXECUTE FUNCTION tenants_ai_requires_onboarding();

