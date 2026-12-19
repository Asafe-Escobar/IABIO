DROP INDEX "tracking_codes_code_key";--> statement-breakpoint
DROP INDEX "whatsapp_instances_tenant_phone_key";--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_codes_tenant_code_key" ON "tracking_codes" USING btree ("tenant_id","code");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_instances_phone_key" ON "whatsapp_instances" USING btree ("phone") WHERE "whatsapp_instances"."phone" is not null;--> statement-breakpoint
ALTER TABLE "tracking_codes" ADD CONSTRAINT "tracking_codes_tenant_id_id_key" UNIQUE("tenant_id","id");