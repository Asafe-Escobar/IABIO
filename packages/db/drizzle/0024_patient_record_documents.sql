CREATE TABLE "clinical_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"doctor_user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" jsonb NOT NULL,
	"status" text DEFAULT 'issued' NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"verification_code" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clinical_documents_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "clinical_documents_kind_valid" CHECK ("clinical_documents"."kind" in ('medical_certificate', 'attendance_declaration', 'referral', 'medical_report', 'exam_request')),
	CONSTRAINT "clinical_documents_status_valid" CHECK ("clinical_documents"."status" in ('issued', 'cancelled')),
	CONSTRAINT "clinical_documents_title_not_empty" CHECK (length(btrim("clinical_documents"."title")) > 0),
	CONSTRAINT "clinical_documents_body_object" CHECK (jsonb_typeof("clinical_documents"."body") = 'object'),
	CONSTRAINT "clinical_documents_body_size" CHECK (length("clinical_documents"."body"::text) <= 40000)
);
--> statement-breakpoint
ALTER TABLE "clinical_documents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "patient_clinical_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"blood_type" text,
	"chronic_conditions" text[] DEFAULT '{}'::text[] NOT NULL,
	"surgeries" text[] DEFAULT '{}'::text[] NOT NULL,
	"family_history" text,
	"current_medications" text[] DEFAULT '{}'::text[] NOT NULL,
	"lifestyle" text,
	"gynecological_obstetric_history" text,
	"notes" text,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patient_clinical_profiles_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "patient_clinical_profiles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "pre_consult_summaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"prompt_version" text NOT NULL,
	"model" text NOT NULL,
	"analysis" jsonb NOT NULL,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pre_consult_summaries_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "pre_consult_summaries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "specialty_assessments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"professional_user_id" uuid NOT NULL,
	"specialty" text NOT NULL,
	"assessed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"data" jsonb NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "specialty_assessments_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "specialty_assessments_specialty_valid" CHECK ("specialty_assessments"."specialty" in ('physician', 'nutritionist', 'nurse', 'physiotherapist')),
	CONSTRAINT "specialty_assessments_data_object" CHECK (jsonb_typeof("specialty_assessments"."data") = 'object'),
	CONSTRAINT "specialty_assessments_data_size" CHECK (length("specialty_assessments"."data"::text) <= 40000)
);
--> statement-breakpoint
ALTER TABLE "specialty_assessments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "vital_signs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"measured_at" timestamp with time zone DEFAULT now() NOT NULL,
	"systolic" integer,
	"diastolic" integer,
	"heart_rate" integer,
	"respiratory_rate" integer,
	"temperature_c" numeric(5, 2),
	"oxygen_saturation" integer,
	"weight_kg" numeric(8, 2),
	"height_cm" numeric(8, 2),
	"bmi" numeric(5, 2),
	"pain_scale" integer,
	"notes" text,
	"recorded_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vital_signs_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "vital_signs_systolic_range" CHECK ("vital_signs"."systolic" is null or "vital_signs"."systolic" between 60 and 260),
	CONSTRAINT "vital_signs_diastolic_range" CHECK ("vital_signs"."diastolic" is null or "vital_signs"."diastolic" between 30 and 180),
	CONSTRAINT "vital_signs_heart_rate_range" CHECK ("vital_signs"."heart_rate" is null or "vital_signs"."heart_rate" between 20 and 250),
	CONSTRAINT "vital_signs_respiratory_rate_range" CHECK ("vital_signs"."respiratory_rate" is null or "vital_signs"."respiratory_rate" between 4 and 80),
	CONSTRAINT "vital_signs_temperature_range" CHECK ("vital_signs"."temperature_c" is null or "vital_signs"."temperature_c" between 30 and 45),
	CONSTRAINT "vital_signs_oxygen_range" CHECK ("vital_signs"."oxygen_saturation" is null or "vital_signs"."oxygen_saturation" between 50 and 100),
	CONSTRAINT "vital_signs_weight_range" CHECK ("vital_signs"."weight_kg" is null or "vital_signs"."weight_kg" between 1 and 500),
	CONSTRAINT "vital_signs_height_range" CHECK ("vital_signs"."height_cm" is null or "vital_signs"."height_cm" between 20 and 300),
	CONSTRAINT "vital_signs_bmi_range" CHECK ("vital_signs"."bmi" is null or "vital_signs"."bmi" between 5 and 200),
	CONSTRAINT "vital_signs_pain_range" CHECK ("vital_signs"."pain_scale" is null or "vital_signs"."pain_scale" between 0 and 10)
);
--> statement-breakpoint
ALTER TABLE "vital_signs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "clinical_notes" ADD COLUMN "physical_exam" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "clinical_notes" ADD COLUMN "hypotheses" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "cpf" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "birth_date" date;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "sex" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "address" jsonb;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "guardian_name" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "guardian_phone" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "emergency_contact_name" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "emergency_contact_phone" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "insurance_name" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "insurance_number" text;--> statement-breakpoint
ALTER TABLE "clinical_documents" ADD CONSTRAINT "clinical_documents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinical_documents" ADD CONSTRAINT "clinical_documents_patient_contact_fk" FOREIGN KEY ("tenant_id","patient_contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinical_documents" ADD CONSTRAINT "clinical_documents_doctor_fk" FOREIGN KEY ("tenant_id","doctor_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_clinical_profiles" ADD CONSTRAINT "patient_clinical_profiles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_clinical_profiles" ADD CONSTRAINT "patient_clinical_profiles_patient_contact_fk" FOREIGN KEY ("tenant_id","patient_contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_clinical_profiles" ADD CONSTRAINT "patient_clinical_profiles_updated_by_fk" FOREIGN KEY ("tenant_id","updated_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pre_consult_summaries" ADD CONSTRAINT "pre_consult_summaries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pre_consult_summaries" ADD CONSTRAINT "pre_consult_summaries_patient_contact_fk" FOREIGN KEY ("tenant_id","patient_contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pre_consult_summaries" ADD CONSTRAINT "pre_consult_summaries_requested_by_fk" FOREIGN KEY ("tenant_id","requested_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "specialty_assessments" ADD CONSTRAINT "specialty_assessments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "specialty_assessments" ADD CONSTRAINT "specialty_assessments_patient_contact_fk" FOREIGN KEY ("tenant_id","patient_contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "specialty_assessments" ADD CONSTRAINT "specialty_assessments_professional_fk" FOREIGN KEY ("tenant_id","professional_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vital_signs" ADD CONSTRAINT "vital_signs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vital_signs" ADD CONSTRAINT "vital_signs_patient_contact_fk" FOREIGN KEY ("tenant_id","patient_contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vital_signs" ADD CONSTRAINT "vital_signs_recorded_by_fk" FOREIGN KEY ("tenant_id","recorded_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "clinical_documents_verification_code_key" ON "clinical_documents" USING btree ("verification_code");--> statement-breakpoint
CREATE INDEX "clinical_documents_tenant_patient_idx" ON "clinical_documents" USING btree ("tenant_id","patient_contact_id","issued_at");--> statement-breakpoint
CREATE UNIQUE INDEX "patient_clinical_profiles_tenant_patient_key" ON "patient_clinical_profiles" USING btree ("tenant_id","patient_contact_id");--> statement-breakpoint
CREATE INDEX "pre_consult_summaries_tenant_patient_idx" ON "pre_consult_summaries" USING btree ("tenant_id","patient_contact_id","created_at");--> statement-breakpoint
CREATE INDEX "specialty_assessments_tenant_patient_idx" ON "specialty_assessments" USING btree ("tenant_id","patient_contact_id","assessed_at");--> statement-breakpoint
CREATE INDEX "specialty_assessments_tenant_specialty_idx" ON "specialty_assessments" USING btree ("tenant_id","specialty");--> statement-breakpoint
CREATE INDEX "vital_signs_tenant_patient_idx" ON "vital_signs" USING btree ("tenant_id","patient_contact_id","measured_at");--> statement-breakpoint
CREATE UNIQUE INDEX "contacts_tenant_cpf_key" ON "contacts" USING btree ("tenant_id","cpf") WHERE "contacts"."cpf" is not null;--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_cpf_format" CHECK ("contacts"."cpf" is null or "contacts"."cpf" ~ '^[0-9]{11}$');--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_birth_date_not_future" CHECK ("contacts"."birth_date" is null or "contacts"."birth_date" <= (now() at time zone 'America/Sao_Paulo')::date);--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_sex_valid" CHECK ("contacts"."sex" is null or "contacts"."sex" in ('female', 'male', 'other', 'not_informed'));