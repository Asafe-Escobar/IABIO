CREATE TYPE "public"."attribution_source" AS ENUM('meta_ctwa', 'meta_leadform', 'google_leadform', 'google_whatsapp_link', 'organic', 'unknown');--> statement-breakpoint
CREATE TYPE "public"."consent_source" AS ENUM('inbound_message', 'meta_leadform', 'google_leadform', 'manual');--> statement-breakpoint
CREATE TYPE "public"."conversation_status" AS ENUM('ai', 'human', 'closed');--> statement-breakpoint
CREATE TYPE "public"."conversion_event_name" AS ENUM('lead_engaged', 'qualified_lead', 'scheduled', 'purchase');--> statement-breakpoint
CREATE TYPE "public"."conversion_platform" AS ENUM('meta', 'google');--> statement-breakpoint
CREATE TYPE "public"."conversion_status" AS ENUM('pending', 'sent', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."delivery_status" AS ENUM('received', 'queued', 'sent', 'delivered', 'read', 'failed', 'blocked');--> statement-breakpoint
CREATE TYPE "public"."followup_status" AS ENUM('pending', 'sent', 'cancelled', 'blocked', 'failed');--> statement-breakpoint
CREATE TYPE "public"."handoff_reason" AS ENUM('score_threshold', 'lead_requested_human', 'out_of_policy_negotiation', 'complaint_or_sensitive', 'knowledge_gap', 'reviewer_rejected', 'turn_limit_reached', 'manual_takeover', 'other');--> statement-breakpoint
CREATE TYPE "public"."health_action" AS ENUM('none', 'throttle', 'pause_followups', 'pause_sending_1h', 'pause_instance', 'queue_hold', 'alert');--> statement-breakpoint
CREATE TYPE "public"."health_signal" AS ENUM('unanswered_rate', 'optout_rate', 'send_failures', 'unexpected_disconnect', 'auth_error', 'ramp_exceeded');--> statement-breakpoint
CREATE TYPE "public"."instance_status" AS ENUM('DISCONNECTED', 'PAIRING', 'CONNECTED', 'PAUSED', 'BLOCKED_OR_LOGGED_OUT');--> statement-breakpoint
CREATE TYPE "public"."message_author" AS ENUM('lead', 'ai', 'human');--> statement-breakpoint
CREATE TYPE "public"."message_direction" AS ENUM('inbound', 'outbound');--> statement-breakpoint
CREATE TYPE "public"."message_type" AS ENUM('text', 'audio', 'image', 'document', 'location', 'other');--> statement-breakpoint
CREATE TYPE "public"."owner_type" AS ENUM('ai', 'human');--> statement-breakpoint
CREATE TYPE "public"."pipeline_stage" AS ENUM('NEW', 'AI_ENGAGED', 'QUALIFIED', 'WITH_HUMAN', 'PROPOSAL_OR_SCHEDULED', 'WON', 'LOST', 'DISQUALIFIED', 'NURTURE');--> statement-breakpoint
CREATE TYPE "public"."reviewer_verdict" AS ENUM('approved', 'rejected', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."tenant_plan" AS ENUM('trial', 'starter', 'pro', 'enterprise');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('admin', 'manager', 'agent');--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"model" text,
	"prompt_version" text NOT NULL,
	"thinking" text,
	"tool_calls" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"output" text,
	"reviewer_verdict" "reviewer_verdict",
	"reviewer_notes" text,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6) DEFAULT 0 NOT NULL,
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "attributions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"source" "attribution_source" NOT NULL,
	"campaign_id" text,
	"adset_id" text,
	"ad_id" text,
	"adgroup_id" text,
	"form_id" text,
	"keyword" text,
	"gclid" text,
	"ctwa_clid" text,
	"source_id" text,
	"source_url" text,
	"headline" text,
	"body" text,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_term" text,
	"utm_content" text,
	"tracking_code" text,
	"raw" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text,
	"phone_e164" text NOT NULL,
	"email" text,
	"city" text,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"consent_contact" boolean DEFAULT false NOT NULL,
	"consent_source" "consent_source",
	"legal_basis" text,
	"opted_out" boolean DEFAULT false NOT NULL,
	"opted_out_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contacts_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "contacts_phone_e164_format" CHECK ("contacts"."phone_e164" ~ '^\+[1-9][0-9]{7,14}$'),
	CONSTRAINT "contacts_opted_out_at" CHECK ((not "contacts"."opted_out") or "contacts"."opted_out_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"instance_id" uuid,
	"status" "conversation_status" DEFAULT 'ai' NOT NULL,
	"last_inbound_at" timestamp with time zone,
	"last_outbound_at" timestamp with time zone,
	"summary" text,
	"ai_turn_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "conversion_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"event_name" "conversion_event_name" NOT NULL,
	"platform" "conversion_platform" NOT NULL,
	"status" "conversion_status" DEFAULT 'pending' NOT NULL,
	"value" numeric(14, 2),
	"currency" text DEFAULT 'BRL',
	"attempts" integer DEFAULT 0 NOT NULL,
	"sent_at" timestamp with time zone,
	"response" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "followups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"status" "followup_status" DEFAULT 'pending' NOT NULL,
	"attempt_number" integer DEFAULT 1 NOT NULL,
	"note" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "followups_attempt_range" CHECK ("followups"."attempt_number" between 1 and 2)
);
--> statement-breakpoint
CREATE TABLE "handoffs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"conversation_id" uuid,
	"reason" "handoff_reason" NOT NULL,
	"summary" text NOT NULL,
	"assigned_user_id" uuid,
	"assigned_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "instance_health_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"instance_id" uuid NOT NULL,
	"signal" "health_signal" NOT NULL,
	"value" numeric(12, 4),
	"threshold" numeric(12, 4),
	"action_taken" "health_action" NOT NULL,
	"details" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "knowledge_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"doc_id" uuid NOT NULL,
	"chunk_index" integer NOT NULL,
	"chunk" text NOT NULL,
	"embedding" vector(1024),
	"token_count" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "knowledge_docs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"source_url" text,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_docs_tenant_id_id_key" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"direction" "message_direction" NOT NULL,
	"author" "message_author" NOT NULL,
	"author_user_id" uuid,
	"type" "message_type" DEFAULT 'text' NOT NULL,
	"text" text,
	"media_url" text,
	"transcription" text,
	"delivery_status" "delivery_status" NOT NULL,
	"wa_message_id" text,
	"raw" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_author_direction" CHECK (("messages"."direction" = 'inbound' and "messages"."author" = 'lead') or ("messages"."direction" = 'outbound' and "messages"."author" in ('ai', 'human')))
);
--> statement-breakpoint
CREATE TABLE "opportunities" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"stage" "pipeline_stage" DEFAULT 'NEW' NOT NULL,
	"score" integer DEFAULT 0 NOT NULL,
	"estimated_value" numeric(14, 2),
	"owner_type" "owner_type" DEFAULT 'ai' NOT NULL,
	"owner_user_id" uuid,
	"lost_reason" text,
	"stage_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunities_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "opportunities_score_range" CHECK ("opportunities"."score" between 0 and 100),
	CONSTRAINT "opportunities_lost_reason_required" CHECK ("opportunities"."stage" not in ('LOST', 'DISQUALIFIED') or ("opportunities"."lost_reason" is not null and length(trim("opportunities"."lost_reason")) > 0))
);
--> statement-breakpoint
CREATE TABLE "qualifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"opportunity_id" uuid NOT NULL,
	"field" text NOT NULL,
	"value" text NOT NULL,
	"confidence" real DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qualifications_confidence_range" CHECK ("qualifications"."confidence" between 0 and 1)
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"plan" "tenant_plan" DEFAULT 'trial' NOT NULL,
	"timezone" text DEFAULT 'America/Sao_Paulo' NOT NULL,
	"agent_config" jsonb DEFAULT '{"qualificationCriteria":[]}'::jsonb NOT NULL,
	"handoff_threshold" integer DEFAULT 70 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenants_slug_unique" UNIQUE("slug"),
	CONSTRAINT "tenants_handoff_threshold_range" CHECK ("tenants"."handoff_threshold" between 0 and 100)
);
--> statement-breakpoint
CREATE TABLE "tracking_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text NOT NULL,
	"gclid" text,
	"campaign_id" text,
	"adgroup_id" text,
	"keyword" text,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_term" text,
	"utm_content" text,
	"landing_url" text,
	"raw" jsonb,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" "user_role" DEFAULT 'agent' NOT NULL,
	"online" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "users_email_lowercase" CHECK ("users"."email" = lower("users"."email"))
);
--> statement-breakpoint
CREATE TABLE "whatsapp_instances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"label" text,
	"phone" text,
	"status" "instance_status" DEFAULT 'DISCONNECTED' NOT NULL,
	"connected_since" timestamp with time zone,
	"device_identity" jsonb,
	"throttle_factor" real DEFAULT 1 NOT NULL,
	"followups_paused" boolean DEFAULT false NOT NULL,
	"sending_paused_until" timestamp with time zone,
	"daily_new_convo_count" integer DEFAULT 0 NOT NULL,
	"daily_new_convo_date" date,
	"proxy_ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "whatsapp_instances_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "whatsapp_instances_throttle_range" CHECK ("whatsapp_instances"."throttle_factor" > 0 and "whatsapp_instances"."throttle_factor" <= 1)
);
--> statement-breakpoint
CREATE TABLE "whatsapp_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"instance_id" uuid NOT NULL,
	"encrypted_creds" text NOT NULL,
	"encrypted_keys" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attributions" ADD CONSTRAINT "attributions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attributions" ADD CONSTRAINT "attributions_opportunity_fk" FOREIGN KEY ("tenant_id","opportunity_id") REFERENCES "public"."opportunities"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_contact_fk" FOREIGN KEY ("tenant_id","contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_instance_fk" FOREIGN KEY ("tenant_id","instance_id") REFERENCES "public"."whatsapp_instances"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversion_events" ADD CONSTRAINT "conversion_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversion_events" ADD CONSTRAINT "conversion_events_opportunity_fk" FOREIGN KEY ("tenant_id","opportunity_id") REFERENCES "public"."opportunities"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followups" ADD CONSTRAINT "followups_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followups" ADD CONSTRAINT "followups_opportunity_fk" FOREIGN KEY ("tenant_id","opportunity_id") REFERENCES "public"."opportunities"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoffs" ADD CONSTRAINT "handoffs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoffs" ADD CONSTRAINT "handoffs_opportunity_fk" FOREIGN KEY ("tenant_id","opportunity_id") REFERENCES "public"."opportunities"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoffs" ADD CONSTRAINT "handoffs_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoffs" ADD CONSTRAINT "handoffs_assigned_user_fk" FOREIGN KEY ("tenant_id","assigned_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instance_health_events" ADD CONSTRAINT "instance_health_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instance_health_events" ADD CONSTRAINT "instance_health_events_instance_fk" FOREIGN KEY ("tenant_id","instance_id") REFERENCES "public"."whatsapp_instances"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_doc_fk" FOREIGN KEY ("tenant_id","doc_id") REFERENCES "public"."knowledge_docs"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_docs" ADD CONSTRAINT "knowledge_docs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_fk" FOREIGN KEY ("tenant_id","conversation_id") REFERENCES "public"."conversations"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_author_user_fk" FOREIGN KEY ("tenant_id","author_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunities" ADD CONSTRAINT "opportunities_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunities" ADD CONSTRAINT "opportunities_contact_fk" FOREIGN KEY ("tenant_id","contact_id") REFERENCES "public"."contacts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "opportunities" ADD CONSTRAINT "opportunities_owner_user_fk" FOREIGN KEY ("tenant_id","owner_user_id") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qualifications" ADD CONSTRAINT "qualifications_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qualifications" ADD CONSTRAINT "qualifications_opportunity_fk" FOREIGN KEY ("tenant_id","opportunity_id") REFERENCES "public"."opportunities"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_codes" ADD CONSTRAINT "tracking_codes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_instances" ADD CONSTRAINT "whatsapp_instances_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_sessions" ADD CONSTRAINT "whatsapp_sessions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "whatsapp_sessions" ADD CONSTRAINT "whatsapp_sessions_instance_fk" FOREIGN KEY ("tenant_id","instance_id") REFERENCES "public"."whatsapp_instances"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_runs_tenant_conversation_idx" ON "agent_runs" USING btree ("tenant_id","conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "attributions_opportunity_key" ON "attributions" USING btree ("opportunity_id");--> statement-breakpoint
CREATE INDEX "attributions_tenant_campaign_idx" ON "attributions" USING btree ("tenant_id","source","campaign_id");--> statement-breakpoint
CREATE UNIQUE INDEX "contacts_tenant_phone_key" ON "contacts" USING btree ("tenant_id","phone_e164");--> statement-breakpoint
CREATE INDEX "conversations_tenant_contact_idx" ON "conversations" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE INDEX "conversations_tenant_status_idx" ON "conversations" USING btree ("tenant_id","status","last_inbound_at");--> statement-breakpoint
CREATE UNIQUE INDEX "conversion_events_opportunity_event_platform_key" ON "conversion_events" USING btree ("opportunity_id","event_name","platform");--> statement-breakpoint
CREATE INDEX "conversion_events_status_idx" ON "conversion_events" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "followups_due_idx" ON "followups" USING btree ("status","due_at");--> statement-breakpoint
CREATE INDEX "followups_tenant_opportunity_idx" ON "followups" USING btree ("tenant_id","opportunity_id");--> statement-breakpoint
CREATE INDEX "handoffs_tenant_pending_idx" ON "handoffs" USING btree ("tenant_id","accepted_at","created_at");--> statement-breakpoint
CREATE INDEX "handoffs_tenant_opportunity_idx" ON "handoffs" USING btree ("tenant_id","opportunity_id");--> statement-breakpoint
CREATE INDEX "instance_health_events_instance_idx" ON "instance_health_events" USING btree ("tenant_id","instance_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_chunks_doc_index_key" ON "knowledge_chunks" USING btree ("doc_id","chunk_index");--> statement-breakpoint
CREATE INDEX "knowledge_chunks_tenant_idx" ON "knowledge_chunks" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "knowledge_chunks_embedding_hnsw_idx" ON "knowledge_chunks" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "knowledge_docs_tenant_idx" ON "knowledge_docs" USING btree ("tenant_id","active");--> statement-breakpoint
CREATE INDEX "messages_tenant_conversation_idx" ON "messages" USING btree ("tenant_id","conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_conversation_wa_id_key" ON "messages" USING btree ("conversation_id","wa_message_id");--> statement-breakpoint
CREATE INDEX "opportunities_tenant_stage_idx" ON "opportunities" USING btree ("tenant_id","stage");--> statement-breakpoint
CREATE INDEX "opportunities_tenant_contact_idx" ON "opportunities" USING btree ("tenant_id","contact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "qualifications_opportunity_field_key" ON "qualifications" USING btree ("opportunity_id","field");--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_codes_code_key" ON "tracking_codes" USING btree ("code");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_key" ON "users" USING btree ("email");--> statement-breakpoint
CREATE INDEX "users_tenant_role_idx" ON "users" USING btree ("tenant_id","role","online");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_instances_tenant_phone_key" ON "whatsapp_instances" USING btree ("tenant_id","phone");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_sessions_instance_key" ON "whatsapp_sessions" USING btree ("instance_id");