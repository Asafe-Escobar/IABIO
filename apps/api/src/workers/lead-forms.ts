/**
 * Consumer of `lead_form.received` (queue `webhooks`): turns a Meta/Google lead form into
 * contact + opportunity + immutable attribution through `ingestLead`.
 *
 * Consent (§6.4): form leads get `consent_contact = true` only when the form carries an
 * explicit consent answer (a field named like CONSENT_FIELD_RE answered affirmatively).
 */
import { leadFormReceivedEventSchema, type LeadFormReceivedEvent } from '@crm/shared';
import { z } from 'zod';
import { AppError } from '../errors.js';
import { googleLeadPayloadSchema, metaLeadgenValueSchema, type GoogleLeadPayload, type MetaLeadgenValue } from '../routes/webhooks.js';
import type { ServiceCtx } from '../services/context.js';
import { ingestLead, type LeadResult } from '../services/leads.js';

/** Thrown for jobs that must not be retried (bad data, not a transient failure). */
export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentJobError';
  }
}

// ------------------------------------------------------------------ Meta Graph
export interface MetaLeadDetails {
  id: string;
  created_time?: string | undefined;
  ad_id?: string | undefined;
  adset_id?: string | undefined;
  campaign_id?: string | undefined;
  form_id?: string | undefined;
  field_data: { name: string; values: string[] }[];
}

export interface MetaLeadFetcher {
  fetchLead(leadgenId: string, pageId: string | undefined): Promise<MetaLeadDetails>;
}

const metaLeadDetailsSchema = z.object({
  id: z.string(),
  created_time: z.string().optional(),
  ad_id: z.string().optional(),
  adset_id: z.string().optional(),
  campaign_id: z.string().optional(),
  form_id: z.string().optional(),
  field_data: z.array(z.object({ name: z.string(), values: z.array(z.string()).default([]) })).default([]),
});

/** Graph API client. The page access token comes from env; never logged. */
export function createMetaGraphFetcher(opts: { accessToken: string; apiVersion?: string; timeoutMs?: number }): MetaLeadFetcher {
  const version = opts.apiVersion ?? 'v21.0';
  return {
    async fetchLead(leadgenId) {
      const url = new URL(`https://graph.facebook.com/${version}/${encodeURIComponent(leadgenId)}`);
      url.searchParams.set('fields', 'id,created_time,ad_id,adset_id,campaign_id,form_id,field_data');
      const res = await fetch(url, {
        headers: { authorization: `Bearer ${opts.accessToken}` },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      if (res.status === 400 || res.status === 404) throw new PermanentJobError(`graph api rejected lead (${res.status})`);
      if (!res.ok) throw new Error(`graph api error ${res.status}`);
      return metaLeadDetailsSchema.parse(await res.json());
    },
  };
}

// ------------------------------------------------------------------ mapping
/**
 * A question counts as consent only if it is about being contacted (WhatsApp / contact /
 * messages). Accepting terms of use or a privacy policy is not consent to be messaged (§6.4).
 */
const CONSENT_FIELD_RE = /whats\s*app|contato|contact|mensage(m|ns)|message/i;
const YES_RE = /^(sim|yes|true|1|aceito|concordo|autorizo|s)$/i;

interface MappedLead {
  phone: string | undefined;
  name: string | undefined;
  email: string | undefined;
  city: string | undefined;
  consent: boolean;
}

function mapAnswers(answers: { key: string; value: string | undefined }[]): MappedLead {
  const get = (...keys: string[]) => {
    for (const k of keys) {
      const v = answers.find((a) => a.key.toLowerCase() === k.toLowerCase())?.value?.trim();
      if (v) return v;
    }
    return undefined;
  };
  const first = get('first_name', 'FIRST_NAME');
  const last = get('last_name', 'LAST_NAME');
  return {
    phone: get('phone_number', 'PHONE_NUMBER', 'phone', 'telefone', 'whatsapp', 'WORK_PHONE'),
    name: get('full_name', 'FULL_NAME', 'name', 'nome') ?? ([first, last].filter(Boolean).join(' ') || undefined),
    email: get('email', 'EMAIL', 'WORK_EMAIL'),
    city: get('city', 'CITY', 'cidade'),
    consent: answers.some((a) => CONSENT_FIELD_RE.test(a.key) && YES_RE.test(a.value?.trim() ?? '')),
  };
}

export function mapGoogleLead(p: GoogleLeadPayload): MappedLead {
  return mapAnswers(p.user_column_data.map((c) => ({ key: c.column_id ?? c.column_name ?? '', value: c.string_value })));
}

export function mapMetaLead(d: MetaLeadDetails): MappedLead {
  return mapAnswers(d.field_data.map((f) => ({ key: f.name, value: f.values[0] })));
}

// ------------------------------------------------------------------ raw metadata
/*
 * attributions.raw is immutable, so it keeps ids and the names of the questions only, never
 * the answers: personal data lives in contacts/qualifications, where LGPD rectification works.
 */
export function googleRawMetadata(lead: GoogleLeadPayload) {
  return {
    lead_id: lead.lead_id,
    api_version: lead.api_version ?? null,
    form_id: lead.form_id ?? null,
    campaign_id: lead.campaign_id ?? null,
    adgroup_id: lead.adgroup_id ?? null,
    creative_id: lead.creative_id ?? null,
    gcl_id: lead.gcl_id ?? null,
    columns: lead.user_column_data.map((c) => c.column_id ?? c.column_name ?? null),
  };
}

export function metaRawMetadata(value: MetaLeadgenValue, details: MetaLeadDetails) {
  return {
    leadgen_id: value.leadgen_id,
    page_id: value.page_id ?? null,
    form_id: details.form_id ?? value.form_id ?? null,
    ad_id: details.ad_id ?? value.ad_id ?? null,
    adset_id: details.adset_id ?? value.adgroup_id ?? null,
    campaign_id: details.campaign_id ?? null,
    created_time: details.created_time ?? value.created_time ?? null,
    fields: details.field_data.map((f) => f.name),
  };
}

// ------------------------------------------------------------------ processor
export interface LeadFormDeps {
  ctx: Pick<ServiceCtx, 'db'> & Partial<Pick<ServiceCtx, 'realtime'>>;
  meta?: MetaLeadFetcher | undefined;
}

export type LeadFormOutcome = { status: 'ingested'; result: LeadResult } | { status: 'skipped'; reason: string };

export async function processLeadForm(deps: LeadFormDeps, data: unknown): Promise<LeadFormOutcome> {
  const parsed = leadFormReceivedEventSchema.safeParse(data);
  if (!parsed.success) throw new PermanentJobError('invalid lead_form.received payload');
  const event: LeadFormReceivedEvent = parsed.data;
  return event.platform === 'google' ? processGoogle(deps, event) : processMeta(deps, event);
}

async function ingest(deps: LeadFormDeps, tenantId: string, m: MappedLead, attribution: Parameters<typeof ingestLead>[1]['attribution'], source: 'meta_leadform' | 'google_leadform'): Promise<LeadFormOutcome> {
  if (!m.phone) return { status: 'skipped', reason: 'no_phone' };
  try {
    const result = await ingestLead(deps.ctx, {
      tenantId,
      phone: m.phone,
      name: m.name,
      email: m.email,
      city: m.city,
      consent: m.consent ? { granted: true, source, legalBasis: 'consent' } : undefined,
      attribution,
    });
    return { status: 'ingested', result };
  } catch (err) {
    if (err instanceof AppError && err.statusCode < 500) throw new PermanentJobError(err.message);
    throw err;
  }
}

async function processGoogle(deps: LeadFormDeps, event: LeadFormReceivedEvent): Promise<LeadFormOutcome> {
  const p = googleLeadPayloadSchema.safeParse(event.payload);
  if (!p.success) throw new PermanentJobError('invalid google lead payload');
  const lead = p.data;
  // "Send test data" in Google Ads: never a real person.
  if (lead.is_test) return { status: 'skipped', reason: 'test_lead' };
  return ingest(
    deps,
    event.tenantId,
    mapGoogleLead(lead),
    {
      source: 'google_leadform',
      externalLeadId: lead.lead_id,
      gclid: lead.gcl_id ?? null,
      campaignId: lead.campaign_id ?? null,
      adgroupId: lead.adgroup_id ?? null,
      adId: lead.creative_id ?? null,
      formId: lead.form_id ?? null,
      raw: googleRawMetadata(lead),
    },
    'google_leadform',
  );
}

async function processMeta(deps: LeadFormDeps, event: LeadFormReceivedEvent): Promise<LeadFormOutcome> {
  const v = metaLeadgenValueSchema.safeParse(event.payload);
  if (!v.success) throw new PermanentJobError('invalid meta leadgen payload');
  const value: MetaLeadgenValue = v.data;
  if (!deps.meta) throw new Error('META_PAGE_ACCESS_TOKEN not configured: cannot fetch lead answers'); // retried
  const details = await deps.meta.fetchLead(value.leadgen_id, value.page_id);
  return ingest(
    deps,
    event.tenantId,
    mapMetaLead(details),
    {
      source: 'meta_leadform',
      externalLeadId: value.leadgen_id,
      adId: details.ad_id ?? value.ad_id ?? null,
      adsetId: details.adset_id ?? value.adgroup_id ?? null,
      campaignId: details.campaign_id ?? null,
      formId: details.form_id ?? value.form_id ?? null,
      raw: metaRawMetadata(value, details),
    },
    'meta_leadform',
  );
}
