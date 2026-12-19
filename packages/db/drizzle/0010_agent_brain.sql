CREATE TYPE "public"."agent_run_status" AS ENUM('replied', 'handoff', 'skipped', 'error');--> statement-breakpoint
CREATE TYPE "public"."brain_entry_source" AS ENUM('mined', 'manual');--> statement-breakpoint
CREATE TYPE "public"."brain_entry_status" AS ENUM('proposed', 'approved', 'rejected', 'retired');--> statement-breakpoint
CREATE TYPE "public"."brain_entry_type" AS ENUM('fact', 'playbook', 'gap', 'example');--> statement-breakpoint
CREATE TYPE "public"."brain_example_outcome" AS ENUM('qualified', 'scheduled', 'won', 'lost', 'disqualified', 'opted_out');--> statement-breakpoint
CREATE TYPE "public"."brain_version_status" AS ENUM('draft', 'canary', 'active', 'retired');--> statement-breakpoint
CREATE TYPE "public"."contact_memory_source" AS ENUM('extractor', 'human', 'lead_form');--> statement-breakpoint
CREATE TABLE "agent_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"profile" jsonb NOT NULL,
	"is_active" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"note" text,
	"activated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_profiles_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "agent_profiles_tenant_version_key" UNIQUE("tenant_id","version"),
	CONSTRAINT "agent_profiles_version_positive" CHECK ("agent_profiles"."version" >= 1),
	CONSTRAINT "agent_profiles_active_has_activated_at" CHECK (not "agent_profiles"."is_active" or "agent_profiles"."activated_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "brain_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"type" "brain_entry_type" NOT NULL,
	"status" "brain_entry_status" DEFAULT 'proposed' NOT NULL,
	"source" "brain_entry_source" NOT NULL,
	"title" text,
	"content" text NOT NULL,
	"embedding" vector(1024),
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"evidence_count" integer DEFAULT 1 NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"brain_version" integer,
	"retired_at" timestamp with time zone,
	"retired_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "brain_entries_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "brain_entries_content_not_empty" CHECK (length(btrim("brain_entries"."content")) > 0),
	CONSTRAINT "brain_entries_evidence_count_non_negative" CHECK ("brain_entries"."evidence_count" >= 0),
	CONSTRAINT "brain_entries_approved_has_approved_at" CHECK ("brain_entries"."status" <> 'approved' or "brain_entries"."approved_at" is not null),
	CONSTRAINT "brain_entries_human_approval" CHECK ("brain_entries"."type" not in ('fact', 'gap') or "brain_entries"."approved_at" is null or "brain_entries"."approved_by" is not null),
	CONSTRAINT "brain_entries_retired_has_retired_at" CHECK ("brain_entries"."status" <> 'retired' or "brain_entries"."retired_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "brain_examples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"entry_id" uuid,
	"source_conversation_id" uuid,
	"content" text NOT NULL,
	"embedding" vector(1024),
	"outcome" "brain_example_outcome" NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "brain_examples_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "brain_examples_content_not_empty" CHECK (length(btrim("brain_examples"."content")) > 0)
);
--> statement-breakpoint
CREATE TABLE "brain_version_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"brain_version" integer NOT NULL,
	"entry_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brain_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" "brain_version_status" DEFAULT 'draft' NOT NULL,
	"rollout_percent" integer DEFAULT 10 NOT NULL,
	"metrics" jsonb DEFAULT '{"conversations":0}'::jsonb NOT NULL,
	"created_by" uuid,
	"note" text,
	"activated_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "brain_versions_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "brain_versions_tenant_version_key" UNIQUE("tenant_id","version"),
	CONSTRAINT "brain_versions_version_positive" CHECK ("brain_versions"."version" >= 1),
	CONSTRAINT "brain_versions_rollout_range" CHECK ("brain_versions"."rollout_percent" between 0 and 100),
	CONSTRAINT "brain_versions_active_has_activated_at" CHECK ("brain_versions"."status" <> 'active' or "brain_versions"."activated_at" is not null),
	CONSTRAINT "brain_versions_retired_has_retired_at" CHECK ("brain_versions"."status" <> 'retired' or "brain_versions"."retired_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "contact_memories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" text NOT NULL,
	"confidence" real DEFAULT 1 NOT NULL,
	"source" "contact_memory_source" DEFAULT 'extractor' NOT NULL,
	"source_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contact_memories_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "contact_memories_key_format" CHECK ("contact_memories"."key" ~ '^[a-z0-9_]{1,64}$'),
	CONSTRAINT "contact_memories_value_not_empty" CHECK (length(btrim("contact_memories"."value")) > 0),
	CONSTRAINT "contact_memories_confidence_range" CHECK ("contact_memories"."confidence" between 0 and 1)
);
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_id_id_key" UNIQUE("tenant_id","id");--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_conversation_id_key" UNIQUE("tenant_id","conversation_id","id");--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "opportunity_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "trigger_message_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "status" "agent_run_status";--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "attempts" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "error" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "brain_version" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "agent_profile_version" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "cache_read_tokens" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "cache_write_tokens" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "summarized_until_message_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD CONSTRAINT "agent_profiles_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_entries" ADD CONSTRAINT "brain_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_entries" ADD CONSTRAINT "brain_entries_approved_by_fk" FOREIGN KEY ("tenant_id","approved_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_entries" ADD CONSTRAINT "brain_entries_brain_version_fk" FOREIGN KEY ("tenant_id","brain_version") REFERENCES "public"."brain_versions"("tenant_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_examples" ADD CONSTRAINT "brain_examples_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_examples" ADD CONSTRAINT "brain_examples_entry_fk" FOREIGN KEY ("tenant_id","entry_id") REFERENCES "public"."brain_entries"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_examples" ADD CONSTRAINT "brain_examples_source_conversation_fk" FOREIGN KEY ("tenant_id","source_conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_version_entries" ADD CONSTRAINT "brain_version_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_version_entries" ADD CONSTRAINT "brain_version_entries_version_fk" FOREIGN KEY ("tenant_id","brain_version") REFERENCES "public"."brain_versions"("tenant_id","version") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_version_entries" ADD CONSTRAINT "brain_version_entries_entry_fk" FOREIGN KEY ("tenant_id","entry_id") REFERENCES "public"."brain_entries"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_versions" ADD CONSTRAINT "brain_versions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brain_versions" ADD CONSTRAINT "brain_versions_created_by_fk" FOREIGN KEY ("tenant_id","created_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_memories" ADD CONSTRAINT "contact_memories_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_memories" ADD CONSTRAINT "contact_memories_contact_fk" FOREIGN KEY ("tenant_id","contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_memories" ADD CONSTRAINT "contact_memories_source_message_fk" FOREIGN KEY ("tenant_id","source_message_id") REFERENCES "public"."messages"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_profiles_one_active_per_tenant" ON "agent_profiles" USING btree ("tenant_id") WHERE "agent_profiles"."is_active";--> statement-breakpoint
CREATE INDEX "brain_entries_tenant_status_type_idx" ON "brain_entries" USING btree ("tenant_id","status","type");--> statement-breakpoint
CREATE INDEX "brain_entries_embedding_hnsw_idx" ON "brain_entries" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "brain_examples_tenant_active_idx" ON "brain_examples" USING btree ("tenant_id","active");--> statement-breakpoint
CREATE INDEX "brain_examples_embedding_hnsw_idx" ON "brain_examples" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "brain_version_entries_version_entry_key" ON "brain_version_entries" USING btree ("tenant_id","brain_version","entry_id");--> statement-breakpoint
CREATE INDEX "brain_version_entries_entry_idx" ON "brain_version_entries" USING btree ("tenant_id","entry_id");--> statement-breakpoint
CREATE UNIQUE INDEX "brain_versions_one_active_per_tenant" ON "brain_versions" USING btree ("tenant_id") WHERE "brain_versions"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "brain_versions_one_canary_per_tenant" ON "brain_versions" USING btree ("tenant_id") WHERE "brain_versions"."status" = 'canary';--> statement-breakpoint
CREATE UNIQUE INDEX "contact_memories_contact_key" ON "contact_memories" USING btree ("tenant_id","contact_id","key");--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_opportunity_fk" FOREIGN KEY ("tenant_id","opportunity_id") REFERENCES "public"."opportunities"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_trigger_message_fk" FOREIGN KEY ("tenant_id","conversation_id","trigger_message_id") REFERENCES "public"."messages"("tenant_id","conversation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_brain_version_fk" FOREIGN KEY ("tenant_id","brain_version") REFERENCES "public"."brain_versions"("tenant_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_agent_profile_version_fk" FOREIGN KEY ("tenant_id","agent_profile_version") REFERENCES "public"."agent_profiles"("tenant_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_summarized_until_fk" FOREIGN KEY ("tenant_id","id","summarized_until_message_id") REFERENCES "public"."messages"("tenant_id","conversation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_runs_tenant_brain_version_idx" ON "agent_runs" USING btree ("tenant_id","brain_version","created_at");--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_attempts_range" CHECK ("agent_runs"."attempts" between 1 and 10);--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_tokens_non_negative" CHECK ("agent_runs"."tokens_in" >= 0 and "agent_runs"."tokens_out" >= 0 and "agent_runs"."cache_read_tokens" >= 0 and "agent_runs"."cache_write_tokens" >= 0);--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_error_status" CHECK ("agent_runs"."status" is distinct from 'error' or "agent_runs"."error" is not null);--> statement-breakpoint
CREATE TRIGGER agent_profiles_set_updated_at BEFORE UPDATE ON agent_profiles FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER brain_versions_set_updated_at BEFORE UPDATE ON brain_versions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER brain_entries_set_updated_at BEFORE UPDATE ON brain_entries FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER brain_examples_set_updated_at BEFORE UPDATE ON brain_examples FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER contact_memories_set_updated_at BEFORE UPDATE ON contact_memories FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
CREATE TRIGGER brain_version_entries_append_only BEFORE UPDATE ON brain_version_entries FOR EACH ROW EXECUTE FUNCTION block_update_append_only();
--> statement-breakpoint
-- A profile version is history: only is_active / activated_at / note may change.
CREATE OR REPLACE FUNCTION agent_profiles_block_content_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.profile IS DISTINCT FROM OLD.profile
     OR NEW.version IS DISTINCT FROM OLD.version
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'agent_profiles version % is immutable: insert a new version', OLD.version
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER agent_profiles_immutable BEFORE UPDATE ON agent_profiles FOR EACH ROW EXECUTE FUNCTION agent_profiles_block_content_update();
