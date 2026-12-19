CREATE TYPE "public"."conversation_access_action" AS ENUM('view', 'export', 'takeover', 'send_message', 'delete');--> statement-breakpoint
CREATE TABLE "conversation_access_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"action" "conversation_access_action" NOT NULL,
	"ip" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "conversation_access_logs" ADD CONSTRAINT "conversation_access_logs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_access_logs" ADD CONSTRAINT "conversation_access_logs_user_fk" FOREIGN KEY ("tenant_id","user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_access_logs" ADD CONSTRAINT "conversation_access_logs_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_access_logs_conversation_idx" ON "conversation_access_logs" USING btree ("tenant_id","conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "conversation_access_logs_user_idx" ON "conversation_access_logs" USING btree ("tenant_id","user_id","created_at");--> statement-breakpoint
CREATE TRIGGER conversation_access_logs_set_updated_at BEFORE UPDATE ON conversation_access_logs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
