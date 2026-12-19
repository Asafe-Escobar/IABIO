CREATE TYPE "public"."agent_style_status" AS ENUM('proposed', 'active', 'rejected', 'retired');--> statement-breakpoint
CREATE TABLE "agent_style_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" "agent_style_status" DEFAULT 'proposed' NOT NULL,
	"summary" text NOT NULL,
	"traits" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"examples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_conversation_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"approved_by" uuid,
	"activated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_style_profiles_tenant_version_key" UNIQUE("tenant_id","version"),
	CONSTRAINT "agent_style_profiles_version_positive" CHECK ("agent_style_profiles"."version" > 0),
	CONSTRAINT "agent_style_profiles_summary_not_empty" CHECK (length(btrim("agent_style_profiles"."summary")) > 0),
	CONSTRAINT "agent_style_profiles_examples_array" CHECK (jsonb_typeof("agent_style_profiles"."examples") = 'array'),
	CONSTRAINT "agent_style_profiles_active_has_activated_at" CHECK ("agent_style_profiles"."status" <> 'active' or "agent_style_profiles"."activated_at" is not null),
	CONSTRAINT "agent_style_profiles_no_pii" CHECK ("agent_style_profiles"."summary" !~ '\+?\d[\d\s().-]{9,}\d' and "agent_style_profiles"."summary" !~* '[^\s@]+@[^\s@]+\.[a-z]{2,}' and "agent_style_profiles"."examples"::text !~ '\+?\d[\d\s().-]{9,}\d' and "agent_style_profiles"."examples"::text !~* '[^\s@]+@[^\s@]+\.[a-z]{2,}')
);
--> statement-breakpoint
ALTER TABLE "agent_style_profiles" ADD CONSTRAINT "agent_style_profiles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_style_profiles" ADD CONSTRAINT "agent_style_profiles_approved_by_fk" FOREIGN KEY ("tenant_id","approved_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_style_profiles_one_active_per_tenant" ON "agent_style_profiles" USING btree ("tenant_id") WHERE "agent_style_profiles"."status" = 'active';