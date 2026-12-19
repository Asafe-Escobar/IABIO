-- Opt-out is permanent (AGENTS.md section 3.1 item 4): an ordinary UPDATE can never turn
-- opted_out back to false, and opted_out_at keeps its first value. The only way back is an
-- explicit new consent, done in a transaction that sets `crm.allow_opt_in = 'on'` locally
-- (see reactivateOptedOutContact in @crm/db).
CREATE OR REPLACE FUNCTION contacts_keep_opt_out() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.opted_out AND NOT NEW.opted_out THEN
    IF coalesce(current_setting('crm.allow_opt_in', true), '') <> 'on' THEN
      RAISE EXCEPTION 'contact opt-out is permanent (id=%)', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
  ELSIF OLD.opted_out AND NEW.opted_out THEN
    NEW.opted_out_at := OLD.opted_out_at;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS contacts_keep_opt_out ON contacts;
--> statement-breakpoint
CREATE TRIGGER contacts_keep_opt_out
  BEFORE UPDATE ON contacts
  FOR EACH ROW EXECUTE FUNCTION contacts_keep_opt_out();
--> statement-breakpoint
-- updated_at maintained by the database too (raw SQL, other clients).
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS tenants_set_updated_at ON tenants;
--> statement-breakpoint
CREATE TRIGGER tenants_set_updated_at BEFORE UPDATE ON tenants FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS users_set_updated_at ON users;
--> statement-breakpoint
CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS whatsapp_instances_set_updated_at ON whatsapp_instances;
--> statement-breakpoint
CREATE TRIGGER whatsapp_instances_set_updated_at BEFORE UPDATE ON whatsapp_instances FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS whatsapp_sessions_set_updated_at ON whatsapp_sessions;
--> statement-breakpoint
CREATE TRIGGER whatsapp_sessions_set_updated_at BEFORE UPDATE ON whatsapp_sessions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS instance_health_events_set_updated_at ON instance_health_events;
--> statement-breakpoint
CREATE TRIGGER instance_health_events_set_updated_at BEFORE UPDATE ON instance_health_events FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS contacts_set_updated_at ON contacts;
--> statement-breakpoint
CREATE TRIGGER contacts_set_updated_at BEFORE UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS opportunities_set_updated_at ON opportunities;
--> statement-breakpoint
CREATE TRIGGER opportunities_set_updated_at BEFORE UPDATE ON opportunities FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS attributions_set_updated_at ON attributions;
--> statement-breakpoint
CREATE TRIGGER attributions_set_updated_at BEFORE UPDATE ON attributions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS tracking_codes_set_updated_at ON tracking_codes;
--> statement-breakpoint
CREATE TRIGGER tracking_codes_set_updated_at BEFORE UPDATE ON tracking_codes FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS conversations_set_updated_at ON conversations;
--> statement-breakpoint
CREATE TRIGGER conversations_set_updated_at BEFORE UPDATE ON conversations FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS messages_set_updated_at ON messages;
--> statement-breakpoint
CREATE TRIGGER messages_set_updated_at BEFORE UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS qualifications_set_updated_at ON qualifications;
--> statement-breakpoint
CREATE TRIGGER qualifications_set_updated_at BEFORE UPDATE ON qualifications FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS agent_runs_set_updated_at ON agent_runs;
--> statement-breakpoint
CREATE TRIGGER agent_runs_set_updated_at BEFORE UPDATE ON agent_runs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS handoffs_set_updated_at ON handoffs;
--> statement-breakpoint
CREATE TRIGGER handoffs_set_updated_at BEFORE UPDATE ON handoffs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS followups_set_updated_at ON followups;
--> statement-breakpoint
CREATE TRIGGER followups_set_updated_at BEFORE UPDATE ON followups FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS knowledge_docs_set_updated_at ON knowledge_docs;
--> statement-breakpoint
CREATE TRIGGER knowledge_docs_set_updated_at BEFORE UPDATE ON knowledge_docs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS knowledge_chunks_set_updated_at ON knowledge_chunks;
--> statement-breakpoint
CREATE TRIGGER knowledge_chunks_set_updated_at BEFORE UPDATE ON knowledge_chunks FOR EACH ROW EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
DROP TRIGGER IF EXISTS conversion_events_set_updated_at ON conversion_events;
--> statement-breakpoint
CREATE TRIGGER conversion_events_set_updated_at BEFORE UPDATE ON conversion_events FOR EACH ROW EXECUTE FUNCTION set_updated_at();
