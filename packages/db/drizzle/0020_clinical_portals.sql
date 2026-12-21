ALTER TYPE "public"."user_role" ADD VALUE 'doctor';--> statement-breakpoint
ALTER TYPE "public"."user_role" ADD VALUE 'patient';--> statement-breakpoint
CREATE TABLE "allergies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"substance" text NOT NULL,
	"severity" text DEFAULT 'moderate' NOT NULL,
	"notes" text,
	"recorded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "allergies_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "allergies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "anamnesis_forms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"appointment_id" uuid,
	"token" uuid DEFAULT gen_random_uuid() NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"answers" jsonb,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"filled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "anamnesis_forms_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "anamnesis_forms" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "appointments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"doctor_user_id" uuid,
	"type" text NOT NULL,
	"specialty" text,
	"title" text,
	"scheduled_at" timestamp with time zone NOT NULL,
	"duration_minutes" integer NOT NULL,
	"status" text DEFAULT 'scheduled' NOT NULL,
	"notes" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "appointments_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "appointments_duration_positive" CHECK ("appointments"."duration_minutes" > 0)
);
--> statement-breakpoint
ALTER TABLE "appointments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "body_measurements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"doctor_user_id" uuid,
	"measured_at" timestamp with time zone NOT NULL,
	"weight_kg" numeric(8, 2),
	"body_fat_pct" numeric(6, 2),
	"lean_mass_kg" numeric(8, 2),
	"skeletal_muscle_kg" numeric(8, 2),
	"visceral_fat" numeric(6, 2),
	"bmr_kcal" integer,
	"circumferences" jsonb,
	"skinfolds" jsonb,
	"source" text DEFAULT 'manual' NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "body_measurements_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "body_measurements" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "care_packages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"name" text NOT NULL,
	"total_sessions" integer NOT NULL,
	"used_sessions" integer DEFAULT 0 NOT NULL,
	"price_cents" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"valid_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "care_packages_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "care_packages_sessions" CHECK ("care_packages"."total_sessions" > 0 and "care_packages"."used_sessions" >= 0 and "care_packages"."used_sessions" <= "care_packages"."total_sessions"),
	CONSTRAINT "care_packages_price" CHECK ("care_packages"."price_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "care_packages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "check_ins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"week_start" timestamp with time zone NOT NULL,
	"energy" integer NOT NULL,
	"sleep" integer NOT NULL,
	"stress" integer NOT NULL,
	"recovery" integer NOT NULL,
	"adherence" integer NOT NULL,
	"notes" text,
	"alert_level" text DEFAULT 'none' NOT NULL,
	"escalated_to" text DEFAULT 'none' NOT NULL,
	"handled_at" timestamp with time zone,
	"handled_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "check_ins_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "check_ins_scores_range" CHECK ("check_ins"."energy" between 1 and 5 and "check_ins"."sleep" between 1 and 5 and "check_ins"."stress" between 1 and 5 and "check_ins"."recovery" between 1 and 5 and "check_ins"."adherence" between 1 and 5)
);
--> statement-breakpoint
ALTER TABLE "check_ins" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "clinical_notes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"doctor_user_id" uuid NOT NULL,
	"appointment_id" uuid,
	"subjective" text DEFAULT '' NOT NULL,
	"objective" text DEFAULT '' NOT NULL,
	"assessment" text DEFAULT '' NOT NULL,
	"plan" text DEFAULT '' NOT NULL,
	"icd_codes" text[] DEFAULT '{}'::text[] NOT NULL,
	"private_notes" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"validated_at" timestamp with time zone,
	"validated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clinical_notes_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "clinical_notes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"granted" boolean NOT NULL,
	"granted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"source" text DEFAULT 'portal' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consents_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "consents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "exam_analytes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"exam_id" uuid NOT NULL,
	"name" text NOT NULL,
	"label" text,
	"value" numeric(14, 4) NOT NULL,
	"unit" text,
	"reference_min" numeric(14, 4),
	"reference_max" numeric(14, 4),
	"target_min" numeric(14, 4),
	"target_max" numeric(14, 4),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exam_analytes_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "exam_analytes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "exams" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"collected_at" timestamp with time zone NOT NULL,
	"lab_name" text,
	"source" text DEFAULT 'manual' NOT NULL,
	"status" text DEFAULT 'reviewed' NOT NULL,
	"notes" text,
	"recorded_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exams_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "exams" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "patient_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"doctor_user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"focus_90_days" text,
	"metrics" jsonb,
	"status" text DEFAULT 'draft' NOT NULL,
	"published_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "patient_reports_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "patient_reports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"appointment_id" uuid,
	"package_id" uuid,
	"amount_cents" integer NOT NULL,
	"method" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"description" text,
	"receipt_number" text,
	"paid_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "payments_amount" CHECK ("payments"."amount_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "payments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "prescriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"patient_contact_id" uuid NOT NULL,
	"doctor_user_id" uuid NOT NULL,
	"appointment_id" uuid,
	"kind" text NOT NULL,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"safety_alerts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"override_reason" text,
	"signed_at" timestamp with time zone,
	"verification_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "prescriptions_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "prescriptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "waitlist_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"specialty" text,
	"priority" integer DEFAULT 0 NOT NULL,
	"notes" text,
	"status" text DEFAULT 'waiting' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "waitlist_entries_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
ALTER TABLE "waitlist_entries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "clinical_director" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "patient_contact_id" uuid;--> statement-breakpoint
ALTER TABLE "allergies" ADD CONSTRAINT "allergies_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "anamnesis_forms" ADD CONSTRAINT "anamnesis_forms_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "appointments" ADD CONSTRAINT "appointments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "body_measurements" ADD CONSTRAINT "body_measurements_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "care_packages" ADD CONSTRAINT "care_packages_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_ins" ADD CONSTRAINT "check_ins_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "clinical_notes" ADD CONSTRAINT "clinical_notes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "consents" ADD CONSTRAINT "consents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exam_analytes" ADD CONSTRAINT "exam_analytes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "exams" ADD CONSTRAINT "exams_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patient_reports" ADD CONSTRAINT "patient_reports_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prescriptions" ADD CONSTRAINT "prescriptions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "waitlist_entries" ADD CONSTRAINT "waitlist_entries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "allergies_tenant_patient_idx" ON "allergies" USING btree ("tenant_id","patient_contact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "anamnesis_forms_token_key" ON "anamnesis_forms" USING btree ("token");--> statement-breakpoint
CREATE INDEX "anamnesis_forms_tenant_contact_idx" ON "anamnesis_forms" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE INDEX "appointments_tenant_scheduled_idx" ON "appointments" USING btree ("tenant_id","scheduled_at");--> statement-breakpoint
CREATE INDEX "appointments_tenant_contact_idx" ON "appointments" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE INDEX "appointments_tenant_doctor_idx" ON "appointments" USING btree ("tenant_id","doctor_user_id");--> statement-breakpoint
CREATE INDEX "body_measurements_tenant_patient_idx" ON "body_measurements" USING btree ("tenant_id","patient_contact_id","measured_at");--> statement-breakpoint
CREATE INDEX "care_packages_tenant_contact_idx" ON "care_packages" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE INDEX "check_ins_tenant_patient_idx" ON "check_ins" USING btree ("tenant_id","patient_contact_id","week_start");--> statement-breakpoint
CREATE INDEX "check_ins_tenant_alert_idx" ON "check_ins" USING btree ("tenant_id","escalated_to","handled_at");--> statement-breakpoint
CREATE INDEX "clinical_notes_tenant_patient_idx" ON "clinical_notes" USING btree ("tenant_id","patient_contact_id");--> statement-breakpoint
CREATE INDEX "clinical_notes_tenant_doctor_idx" ON "clinical_notes" USING btree ("tenant_id","doctor_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "consents_tenant_contact_kind_key" ON "consents" USING btree ("tenant_id","contact_id","kind");--> statement-breakpoint
CREATE INDEX "exam_analytes_tenant_exam_idx" ON "exam_analytes" USING btree ("tenant_id","exam_id");--> statement-breakpoint
CREATE INDEX "exams_tenant_patient_idx" ON "exams" USING btree ("tenant_id","patient_contact_id","collected_at");--> statement-breakpoint
CREATE INDEX "patient_reports_tenant_patient_idx" ON "patient_reports" USING btree ("tenant_id","patient_contact_id","status");--> statement-breakpoint
CREATE INDEX "payments_tenant_contact_idx" ON "payments" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "prescriptions_verification_code_key" ON "prescriptions" USING btree ("verification_code");--> statement-breakpoint
CREATE INDEX "prescriptions_tenant_patient_idx" ON "prescriptions" USING btree ("tenant_id","patient_contact_id");--> statement-breakpoint
CREATE INDEX "waitlist_entries_tenant_status_idx" ON "waitlist_entries" USING btree ("tenant_id","status","priority");--> statement-breakpoint
CREATE INDEX "users_tenant_patient_idx" ON "users" USING btree ("tenant_id","patient_contact_id");