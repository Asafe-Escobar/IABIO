/**
 * POST /internal/gateway/events: webhooks of the WhatsApp gateway (separate service).
 * Auth: X-Gateway-Signature (t=<unix>,v1=<HMAC-SHA256 of "t.body"> with GATEWAY_WEBHOOK_SECRET,
 * contract's verifyWebhook), plus the INTERNAL_ALLOWED_CIDRS allowlist. Idempotent by `eventId`
 * (gateway_webhook_events); the handlers are idempotent too, so a concurrent duplicate is harmless.
 */
import { isIP, isIPv6 } from 'node:net';
import { and, contacts, eq, gatewayWebhookEvents, sql, whatsappInstances } from '@crm/db';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, errorResponseSchema } from '../errors.js';
import { SIGNATURE_HEADER, verifyWebhook, webhookEventSchema, type WebhookEvent } from '../gateway/contract/index.js';
import type { ServiceCtx } from '../services/context.js';
import { recordInbound, updateDelivery } from '../services/conversations.js';
import { invalidateInstances, upsertInstanceCache } from '../services/instances.js';
import { buildAllowList } from './internal.js';

async function handle(ctx: ServiceCtx, e: WebhookEvent) {
  switch (e.type) {
    case 'message.received':
      await recordInbound(ctx, e.tenantId, e.data, e.data.instanceId);
      return;
    case 'message.status': {
      const d = e.data;
      try {
        await updateDelivery(ctx, e.tenantId, d.crmMessageId, { deliveryStatus: d.status, waMessageId: d.waMessageId, reason: d.reason });
      } catch (err) {
        // A status for a message this tenant does not have: acknowledge, nothing to retry.
        if (!(err instanceof AppError && err.code === 'NOT_FOUND')) throw err;
      }
      return;
    }
    case 'instance.updated':
      await upsertInstanceCache(ctx.db, e.tenantId, e.data);
      ctx.realtime.emitToTenant(e.tenantId, 'instance.updated', {
        id: e.data.instanceId,
        status: e.data.status,
        label: e.data.label,
        phone: e.data.phone,
        healthStatus: e.data.healthStatus,
      });
      return;
    case 'guard.event':
    {
      invalidateInstances(e.tenantId);
      const [inst] = await ctx.db
        .select({ status: whatsappInstances.status })
        .from(whatsappInstances)
        .where(and(eq(whatsappInstances.tenantId, e.tenantId), eq(whatsappInstances.id, e.data.instanceId)));
      const { signal, action, value, threshold } = e.data;
      if (inst) ctx.realtime.emitToTenant(e.tenantId, 'instance.updated', { id: e.data.instanceId, status: inst.status, guardEvent: { signal, action, value, threshold } });
      return;
    }
    case 'contact.opted_out': {
      const rows = await ctx.db
        .update(contacts)
        .set({ optedOut: true, optedOutAt: sql`coalesce(${contacts.optedOutAt}, now())`, updatedAt: sql`now()` })
        .where(and(eq(contacts.tenantId, e.tenantId), eq(contacts.phoneE164, e.data.phone), eq(contacts.optedOut, false)))
        .returning();
      for (const c of rows) ctx.realtime.emitToTenant(e.tenantId, 'contact.updated', c);
      return;
    }
  }
}

export const gatewayEventRoutes: FastifyPluginAsync<{ ctx: ServiceCtx; secret: string; allowedCidrs: string[] }> = async (base, { ctx, secret, allowedCidrs }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();
  const allow = buildAllowList(allowedCidrs);

  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 512 * 1024 }, (req: FastifyRequest, body: Buffer, done) => {
    req.rawBody = body;
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      done(new AppError('BAD_REQUEST', 'JSON inválido'), undefined);
    }
  });
  app.addHook('preValidation', async (req) => {
    if (allow) {
      const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
      if (!(isIP(ip) !== 0 && allow.check(ip, isIPv6(ip) ? 'ipv6' : 'ipv4'))) throw new AppError('NOT_FOUND', 'Rota não encontrada');
    }
    const header = req.headers[SIGNATURE_HEADER];
    // t=<unix>,v1=<hex HMAC of "t.body">; older than 300 s is refused (replay).
    if (!req.rawBody || !verifyWebhook(req.rawBody.toString('utf8'), typeof header === 'string' ? header : undefined, secret)) {
      throw new AppError('UNAUTHORIZED', 'Assinatura do gateway inválida');
    }
  });

  app.post(
    '/internal/gateway/events',
    {
      schema: {
        hide: true,
        body: webhookEventSchema,
        response: { 200: z.object({ ok: z.literal(true), duplicate: z.boolean() }), 400: errorResponseSchema, 401: errorResponseSchema, 422: errorResponseSchema },
      },
    },
    async (req) => {
      const e = req.body;
      const [seen] = await ctx.db.select({ id: gatewayWebhookEvents.id }).from(gatewayWebhookEvents).where(eq(gatewayWebhookEvents.id, e.eventId));
      if (seen) return { ok: true as const, duplicate: true };
      await handle(ctx, e);
      await ctx.db.insert(gatewayWebhookEvents).values({ id: e.eventId, tenantId: e.tenantId, type: e.type }).onConflictDoNothing();
      return { ok: true as const, duplicate: false };
    },
  );
};
