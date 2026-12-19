-- conversation_access_logs (0006/0007) becomes the generic access_logs, keeping its rows:
-- rename instead of drop + create.
ALTER TABLE "conversation_access_logs" RENAME TO "access_logs";
--> statement-breakpoint
DROP TRIGGER "conversation_access_logs_append_only" ON "access_logs";
--> statement-breakpoint
ALTER TABLE "access_logs" RENAME CONSTRAINT "conversation_access_logs_pkey" TO "access_logs_pkey";
--> statement-breakpoint
ALTER TABLE "access_logs" RENAME CONSTRAINT "conversation_access_logs_tenant_id_tenants_id_fk" TO "access_logs_tenant_id_tenants_id_fk";
--> statement-breakpoint
ALTER TABLE "access_logs" RENAME CONSTRAINT "conversation_access_logs_user_fk" TO "access_logs_user_fk";
--> statement-breakpoint
ALTER TABLE "access_logs" RENAME COLUMN "conversation_id" TO "resource_id";
--> statement-breakpoint
ALTER TABLE "access_logs" ALTER COLUMN "resource_id" DROP NOT NULL;
--> statement-breakpoint
-- Existing rows are all conversation accesses; the default fills them without an UPDATE.
ALTER TABLE "access_logs" ADD COLUMN "resource_type" text NOT NULL DEFAULT 'conversation';
--> statement-breakpoint
ALTER TABLE "access_logs" ALTER COLUMN "resource_type" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "access_logs" ALTER COLUMN "action" TYPE text USING "action"::text;
--> statement-breakpoint
DROP TYPE "public"."conversation_access_action";
--> statement-breakpoint
ALTER TABLE "access_logs" ADD CONSTRAINT "access_logs_action_not_empty" CHECK (length("access_logs"."action") > 0);
--> statement-breakpoint
ALTER TABLE "access_logs" ADD CONSTRAINT "access_logs_resource_type_not_empty" CHECK (length("access_logs"."resource_type") > 0);
--> statement-breakpoint
DROP INDEX "conversation_access_logs_conversation_idx";
--> statement-breakpoint
ALTER INDEX "conversation_access_logs_user_idx" RENAME TO "access_logs_user_idx";
--> statement-breakpoint
CREATE INDEX "access_logs_resource_idx" ON "access_logs" USING btree ("tenant_id","resource_type","resource_id","created_at");

--> statement-breakpoint
DROP FUNCTION IF EXISTS conversation_access_logs_block_update();
--> statement-breakpoint
CREATE TABLE "lead_touches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"source" "attribution_source" NOT NULL,
	"external_lead_id" text,
	"raw" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"queue" text NOT NULL,
	"name" text NOT NULL,
	"job_id" text,
	"payload" jsonb NOT NULL,
	"published_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lead_touches" ADD CONSTRAINT "lead_touches_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lead_touches" ADD CONSTRAINT "lead_touches_opportunity_fk" FOREIGN KEY ("tenant_id","opportunity_id") REFERENCES "public"."opportunities"("tenant_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "lead_touches" ADD CONSTRAINT "lead_touches_contact_fk" FOREIGN KEY ("tenant_id","contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "lead_touches_tenant_source_external_lead_key" ON "lead_touches" USING btree ("tenant_id","source","external_lead_id") WHERE "lead_touches"."external_lead_id" is not null;
--> statement-breakpoint
CREATE INDEX "lead_touches_tenant_opportunity_idx" ON "lead_touches" USING btree ("tenant_id","opportunity_id","created_at");
--> statement-breakpoint
CREATE INDEX "outbox_events_pending_idx" ON "outbox_events" USING btree ("published_at" NULLS FIRST,"created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_events_tenant_job_id_key" ON "outbox_events" USING btree ("tenant_id","job_id") WHERE "outbox_events"."job_id" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX "messages_tenant_inbound_wa_id_key" ON "messages" USING btree ("tenant_id","wa_message_id") WHERE "messages"."direction" = 'inbound' and "messages"."wa_message_id" is not null;
--> statement-breakpoint
CREATE TRIGGER outbox_events_set_updated_at BEFORE UPDATE ON outbox_events FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
-- Generic guard for append-only tables (access_logs, lead_touches).
CREATE OR REPLACE FUNCTION block_update_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (id=%)', TG_TABLE_NAME, OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER lead_touches_append_only BEFORE UPDATE ON lead_touches FOR EACH ROW EXECUTE FUNCTION block_update_append_only();
--> statement-breakpoint
CREATE TRIGGER access_logs_append_only BEFORE UPDATE ON access_logs FOR EACH ROW EXECUTE FUNCTION block_update_append_only();
