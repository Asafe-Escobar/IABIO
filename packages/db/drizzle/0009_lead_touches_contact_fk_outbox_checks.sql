ALTER TABLE "opportunities" ADD CONSTRAINT "opportunities_tenant_id_id_contact_key" UNIQUE("tenant_id","id","contact_id");--> statement-breakpoint
ALTER TABLE "lead_touches" DROP CONSTRAINT "lead_touches_opportunity_fk";
--> statement-breakpoint
DROP INDEX "outbox_events_pending_idx";--> statement-breakpoint
ALTER TABLE "lead_touches" ADD CONSTRAINT "lead_touches_opportunity_contact_fk" FOREIGN KEY ("tenant_id","opportunity_id","contact_id") REFERENCES "public"."opportunities"("tenant_id","id","contact_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_events_pending_idx" ON "outbox_events" USING btree ("created_at") WHERE "outbox_events"."published_at" is null;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_queue_not_empty" CHECK (length("outbox_events"."queue") > 0);--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_name_not_empty" CHECK (length("outbox_events"."name") > 0);--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_attempts_non_negative" CHECK ("outbox_events"."attempts" >= 0);