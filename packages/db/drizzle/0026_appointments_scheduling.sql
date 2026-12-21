ALTER TABLE "appointments" ADD COLUMN "opportunity_id" uuid;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "external_event_id" text;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "external_provider" text;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "source" text DEFAULT 'staff' NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_opportunity_fk" FOREIGN KEY ("tenant_id","opportunity_id") REFERENCES "public"."opportunities"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "appointments_tenant_opportunity_idx" ON "appointments" USING btree ("tenant_id","opportunity_id");--> statement-breakpoint
CREATE UNIQUE INDEX "appointments_external_event_key" ON "appointments" USING btree ("tenant_id","external_provider","external_event_id") WHERE "appointments"."external_event_id" is not null;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_source" CHECK ("appointments"."source" in ('ai', 'staff'));--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_external_provider" CHECK ("appointments"."external_provider" is null or "appointments"."external_provider" = 'google');--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_external_event_has_provider" CHECK ("appointments"."external_event_id" is null or "appointments"."external_provider" is not null);