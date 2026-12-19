CREATE TABLE "gateway_webhook_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"type" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instance_health_events" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "whatsapp_sessions" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "instance_health_events" CASCADE;--> statement-breakpoint
DROP TABLE "whatsapp_sessions" CASCADE;--> statement-breakpoint
ALTER TABLE "whatsapp_instances" DROP CONSTRAINT "whatsapp_instances_throttle_range";--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_instance_fk";
--> statement-breakpoint
DROP INDEX "whatsapp_instances_phone_key";--> statement-breakpoint
ALTER TABLE "whatsapp_instances" ADD COLUMN "health_status" text;--> statement-breakpoint
ALTER TABLE "whatsapp_instances" ADD COLUMN "ramp" jsonb;--> statement-breakpoint
ALTER TABLE "whatsapp_instances" ADD COLUMN "counters" jsonb;--> statement-breakpoint
ALTER TABLE "whatsapp_instances" ADD COLUMN "last_event_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gateway_webhook_events" ADD CONSTRAINT "gateway_webhook_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gateway_webhook_events_received_idx" ON "gateway_webhook_events" USING btree ("received_at");--> statement-breakpoint
ALTER TABLE "whatsapp_instances" DROP COLUMN "connected_since";--> statement-breakpoint
ALTER TABLE "whatsapp_instances" DROP COLUMN "device_identity";--> statement-breakpoint
ALTER TABLE "whatsapp_instances" DROP COLUMN "throttle_factor";--> statement-breakpoint
ALTER TABLE "whatsapp_instances" DROP COLUMN "followups_paused";--> statement-breakpoint
ALTER TABLE "whatsapp_instances" DROP COLUMN "sending_paused_until";--> statement-breakpoint
ALTER TABLE "whatsapp_instances" DROP COLUMN "daily_new_convo_count";--> statement-breakpoint
ALTER TABLE "whatsapp_instances" DROP COLUMN "daily_new_convo_date";--> statement-breakpoint
ALTER TABLE "whatsapp_instances" DROP COLUMN "proxy_ip";