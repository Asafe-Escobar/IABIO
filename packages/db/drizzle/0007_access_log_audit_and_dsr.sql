CREATE TYPE "public"."data_subject_request_status" AS ENUM('pending', 'completed', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."data_subject_request_type" AS ENUM('erasure', 'access', 'rectification', 'opt_out');--> statement-breakpoint
CREATE TABLE "data_subject_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid,
	"phone_hash" text,
	"request_type" "data_subject_request_type" NOT NULL,
	"status" "data_subject_request_status" DEFAULT 'pending' NOT NULL,
	"requested_by_user_id" uuid,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"executed_at" timestamp with time zone,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_subject_requests_executed_at" CHECK ("data_subject_requests"."status" <> 'completed' or "data_subject_requests"."executed_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "conversation_access_logs" DROP CONSTRAINT "conversation_access_logs_conversation_fk";
--> statement-breakpoint
ALTER TABLE "data_subject_requests" ADD CONSTRAINT "data_subject_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_subject_requests" ADD CONSTRAINT "data_subject_requests_requested_by_fk" FOREIGN KEY ("tenant_id","requested_by_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "data_subject_requests_tenant_status_idx" ON "data_subject_requests" USING btree ("tenant_id","status","requested_at");--> statement-breakpoint
CREATE INDEX "data_subject_requests_tenant_contact_idx" ON "data_subject_requests" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE TRIGGER data_subject_requests_set_updated_at BEFORE UPDATE ON data_subject_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
-- conversation_access_logs is an append-only audit trail.
DROP TRIGGER IF EXISTS conversation_access_logs_set_updated_at ON conversation_access_logs;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION conversation_access_logs_block_update() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'conversation_access_logs is append-only (id=%)', OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS conversation_access_logs_append_only ON conversation_access_logs;
--> statement-breakpoint
CREATE TRIGGER conversation_access_logs_append_only
  BEFORE UPDATE ON conversation_access_logs
  FOR EACH ROW EXECUTE FUNCTION conversation_access_logs_block_update();
