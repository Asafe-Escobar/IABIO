CREATE TABLE "clinical_ai_analyses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"requested_specialty" text,
	"focus" text,
	"prompt_version" text NOT NULL,
	"model" text NOT NULL,
	"analysis" jsonb NOT NULL,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clinical_ai_analyses_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "clinical_ai_analyses" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "clinical_specialty" text;--> statement-breakpoint
ALTER TABLE "clinical_ai_analyses" ADD CONSTRAINT "clinical_ai_analyses_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "clinical_ai_analyses_tenant_patient_idx" ON "clinical_ai_analyses" USING btree ("tenant_id","patient_contact_id","created_at");