/**
 * Lead-form webhooks (AGENTS.md §6). Each handler only authenticates, validates the minimum,
 * resolves the tenant deterministically and enqueues: processing happens in the
 * `webhooks` queue worker. Must answer in < 2 s; when the queue is unreachable the
 * handler answers 503 so Meta/Google retry later.
 */
import { eq, tenants } from '@crm/db';
import { EVENTS, EVENT_QUEUE, type LeadFormReceivedEvent } from '@crm/shared';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Config } from '../config.js';
import { AppError, errorResponseSchema, unauthorized } from '../errors.js';
import { safeJobId } from '../lib/queue.js';
import { verifyMetaSignature, withTimeout } from '../lib/signatures.js';
import { safeEqual } from '../plugins/auth.js';
import type { ServiceCtx } from '../services/context.js';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

/** Budget for enqueueing inside a webhook request. */
export const WEBHOOK_ENQUEUE_TIMEOUT_MS = 1_500;

const idString = z.union([z.string(), z.number()]).transform(String);

export const metaLeadgenValueSchema = z
  .object({
    leadgen_id: idString,
    page_id: idString.optional(),
    form_id: idString.optional(),
    ad_id: idString.optional(),
    adgroup_id: idString.optional(),
    created_time: z.number().optional(),
  })
  .loose();
export type MetaLeadgenValue = z.infer<typeof metaLeadgenValueSchema>;

const metaWebhookSchema = z.object({
  object: z.string(),
  entry: z.array(
    z.object({
      id: idString,
      time: z.number().optional(),
      changes: z.array(z.object({ field: z.string(), value: z.unknown() })).default([]),
    }),
  ),
});

/** Google lead form payload, without the secret `google_key`. */
export const googleLeadPayloadSchema = z
  .object({
    lead_id: idString,
    api_version: z.string().optional(),
    form_id: idString.optional(),
    campaign_id: idString.optional(),
    adgroup_id: idString.optional(),
    creative_id: idString.optional(),
    gcl_id: z.string().optional(),
    is_test: z.boolean().optional(),
    user_column_data: z
      .array(z.object({ column_id: z.string().optional(), column_name: z.string().optional(), string_value: z.string().optional() }).loose())
      .default([]),
  })
  .loose();
export type GoogleLeadPayload = z.infer<typeof googleLeadPayloadSchema>;
const googleLeadSchema = googleLeadPayloadSchema.extend({ google_key: z.string() });

/** Which tenant owns a Meta page. Default tenant only in single-tenant mode (empty map). */
export function resolveMetaTenant(config: Config, pageId: string | undefined): string | undefined {
  if (pageId && config.META_PAGE_TENANTS.has(pageId)) return config.META_PAGE_TENANTS.get(pageId);
  if (config.META_PAGE_TENANTS.size === 0) return config.DEFAULT_TENANT_ID;
  return undefined;
}

const received = z.object({ received: z.number().int(), ignored: z.number().int() });

export const webhookRoutes: FastifyPluginAsync<{ ctx: ServiceCtx; config: Config }> = async (base, { ctx, config }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();

  // Keep the exact bytes: the Meta signature is over the raw body.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 256 * 1024 }, (req: FastifyRequest, body: Buffer, done) => {
    req.rawBody = body;
    if (body.length === 0) return done(null, {});
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      done(new AppError('BAD_REQUEST', 'JSON inválido'), undefined);
    }
  });

  const enqueue = async (event: LeadFormReceivedEvent, jobId: string) => {
    try {
      await withTimeout(ctx.publisher.publish(EVENT_QUEUE[event.type], event.type, event, { jobId }), WEBHOOK_ENQUEUE_TIMEOUT_MS, 'enqueue');
    } catch (err) {
      throw new AppError('SERVICE_UNAVAILABLE', 'Fila indisponível; reenvie mais tarde', { cause: String(err) });
    }
  };

  // ---------------------------------------------------------------- Meta
  app.get(
    '/webhooks/meta',
    {
      schema: {
        tags: ['webhooks'],
        description: 'Verificação de assinatura do webhook do Meta (hub.challenge).',
        querystring: z.object({ 'hub.mode': z.string().optional(), 'hub.verify_token': z.string().optional(), 'hub.challenge': z.string().optional() }),
        response: { 200: z.string(), 403: errorResponseSchema, 503: errorResponseSchema },
      },
    },
    async (req, reply) => {
      if (!config.META_VERIFY_TOKEN) throw new AppError('SERVICE_UNAVAILABLE', 'Webhook do Meta não configurado');
      const q = req.query;
      if (q['hub.mode'] !== 'subscribe' || !q['hub.verify_token'] || !safeEqual(q['hub.verify_token'], config.META_VERIFY_TOKEN)) {
        throw new AppError('FORBIDDEN', 'Token de verificação inválido');
      }
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    },
  );

  app.post(
    '/webhooks/meta',
    {
      schema: {
        tags: ['webhooks'],
        description: 'Webhook `leadgen` do Meta. Exige X-Hub-Signature-256 sobre o corpo bruto.',
        response: { 200: received, 400: errorResponseSchema, 401: errorResponseSchema, 503: errorResponseSchema },
      },
    },
    async (req) => {
      if (!config.META_APP_SECRET) throw new AppError('SERVICE_UNAVAILABLE', 'Webhook do Meta não configurado');
      const header = req.headers['x-hub-signature-256'];
      if (!req.rawBody || !verifyMetaSignature(req.rawBody, typeof header === 'string' ? header : undefined, config.META_APP_SECRET)) {
        throw unauthorized('Assinatura inválida');
      }
      const parsed = metaWebhookSchema.safeParse(req.body);
      if (!parsed.success) throw new AppError('BAD_REQUEST', 'Payload do Meta inválido');

      let count = 0;
      let ignored = 0;
      for (const entry of parsed.data.entry) {
        for (const change of entry.changes) {
          if (change.field !== 'leadgen') {
            ignored++;
            continue;
          }
          const value = metaLeadgenValueSchema.safeParse(change.value);
          if (!value.success) {
            ignored++;
            req.log.warn({ entryId: entry.id }, 'meta leadgen change without leadgen_id');
            continue;
          }
          const pageId = value.data.page_id ?? entry.id;
          const tenantId = resolveMetaTenant(config, pageId);
          if (!tenantId) {
            // Never guess: a lead from an unmapped page could belong to another client.
            ignored++;
            req.log.warn({ pageId, leadgenId: value.data.leadgen_id }, 'meta leadgen from unmapped page dropped');
            continue;
          }
          await enqueue(
            { type: EVENTS.leadFormReceived, tenantId, occurredAt: new Date().toISOString(), platform: 'meta', payload: value.data },
            safeJobId('meta', tenantId, value.data.leadgen_id),
          );
          count++;
        }
      }
      return { received: count, ignored };
    },
  );

  // -------------------------------------------------------------- Google
  app.post(
    '/webhooks/google/lead-form/:tenantId',
    {
      schema: {
        tags: ['webhooks'],
        description: 'Webhook do formulário de lead do Google Ads. A URL cadastrada no Google inclui o tenant; `google_key` precisa bater.',
        params: z.object({ tenantId: z.uuid() }),
        response: { 200: received, 400: errorResponseSchema, 401: errorResponseSchema, 404: errorResponseSchema, 503: errorResponseSchema },
      },
    },
    async (req) => {
      if (!config.GOOGLE_LEADFORM_KEY) throw new AppError('SERVICE_UNAVAILABLE', 'Webhook do Google não configurado');
      const body = req.body as { google_key?: unknown } | undefined;
      const key = typeof body?.google_key === 'string' ? body.google_key : '';
      if (!key || !safeEqual(key, config.GOOGLE_LEADFORM_KEY)) throw unauthorized('Chave inválida');

      const parsed = googleLeadSchema.safeParse(req.body);
      if (!parsed.success) throw new AppError('BAD_REQUEST', 'Payload do Google inválido');
      const { tenantId } = req.params;
      const [tenant] = await withTimeout(
        ctx.db.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenantId)),
        WEBHOOK_ENQUEUE_TIMEOUT_MS,
        'tenant lookup',
      ).catch(() => {
        throw new AppError('SERVICE_UNAVAILABLE', 'Banco indisponível; reenvie mais tarde');
      });
      if (!tenant) throw new AppError('NOT_FOUND', 'Tenant não encontrado');

      // The key is a secret: it never goes to Redis or to the database.
      const { google_key: _secret, ...payload } = parsed.data;
      await enqueue(
        { type: EVENTS.leadFormReceived, tenantId, occurredAt: new Date().toISOString(), platform: 'google', payload },
        safeJobId('google', tenantId, payload.lead_id),
      );
      return { received: 1, ignored: 0 };
    },
  );
};
