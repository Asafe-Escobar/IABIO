/**
 * Internal API for gateway and agent-worker (§4: modules talk only via queue or internal API).
 * Auth: INTERNAL_API_TOKEN. These callers act on behalf of the system, so the tenant comes in
 * the request; every query is still scoped by it, and resources of other tenants are 404.
 * Never exposed outside the internal network (reverse proxy must not route /internal).
 */
import { BlockList, isIP, isIPv6 } from 'node:net';
import { and, eq, whatsappInstances } from '@crm/db';
import { DELIVERY_STATUSES, HANDOFF_REASONS, MESSAGE_TYPES, PIPELINE_STAGES, inboundMessageSchema } from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, errorResponseSchema } from '../errors.js';
import { REALTIME_EVENTS, REALTIME_PAYLOADS } from '../plugins/realtime.js';
import { conversationDto, handoffDto, messageDto, opportunityDetailDto, opportunityDto, qualificationDto, reasonText } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { getContact } from '../services/contacts.js';
import { getConversation, listMessages, recordInbound, recordOutbound, updateDelivery } from '../services/conversations.js';
import { createHandoff } from '../services/handoffs.js';
import { changeStage, getOpportunityDetail, updateOpportunity, upsertQualification } from '../services/opportunities.js';
import { contactDto } from '../schemas.js';
import { internalSecurity } from './common.js';
import { qualificationField } from './opportunities.js';

const tenant = z.object({ tenantId: z.uuid() });
const errors = { 400: errorResponseSchema, 401: errorResponseSchema, 404: errorResponseSchema, 409: errorResponseSchema, 422: errorResponseSchema };

/** BlockList from "10.0.0.0/8,127.0.0.1,::1"; null when empty (token-only mode). */
export function buildAllowList(cidrs: string[]): BlockList | null {
  if (cidrs.length === 0) return null;
  const list = new BlockList();
  for (const entry of cidrs) {
    const [addr, prefix] = entry.split('/');
    const type = addr && isIPv6(addr) ? 'ipv6' : 'ipv4';
    if (!addr || !isIP(addr)) throw new Error(`INTERNAL_ALLOWED_CIDRS: invalid entry "${entry}"`);
    if (prefix === undefined) list.addAddress(addr, type);
    else list.addSubnet(addr, Number(prefix), type);
  }
  return list;
}

export const internalRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; allowedCidrs: string[] }> = async (app, { ctx, allowedCidrs }) => {
  const allow = buildAllowList(allowedCidrs);
  if (allow) {
    app.addHook('onRequest', async (req) => {
      // Socket peer, never req.ip: with TRUST_PROXY, req.ip comes from X-Forwarded-For (spoofable).
      const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
      const ok = isIP(ip) !== 0 && allow.check(ip, isIPv6(ip) ? 'ipv6' : 'ipv4');
      if (!ok) {
        req.log.warn({ ip }, 'internal route from a non-allowed address');
        throw new AppError('NOT_FOUND', 'Rota não encontrada');
      }
    });
  }
  app.addHook('onRequest', app.requireInternal);
  // Not part of the public API document.
  const meta = { tags: ['internal'], security: internalSecurity, hide: true };

  app.post(
    '/inbound-messages',
    {
      schema: {
        ...meta,
        description:
          'Gateway: mensagem recebida do lead. Deduplica contato, cria oportunidade com atribuição CTWA no primeiro contato, abre/reusa conversa, grava a mensagem (idempotente por wa message id) e aplica opt-out por palavra.',
        body: tenant.extend({ message: inboundMessageSchema }),
        response: {
          200: z.object({
            contactId: z.uuid(),
            opportunityId: z.uuid(),
            conversationId: z.uuid(),
            messageId: z.uuid(),
            created: z.boolean(),
            optedOut: z.boolean(),
            conversationStatus: z.enum(['ai', 'human', 'closed']),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const { tenantId, message } = req.body;
      const instanceId = z.uuid().safeParse(message.instanceId).success ? message.instanceId : null;
      if (!instanceId) throw new AppError('UNPROCESSABLE', 'instanceId precisa ser o id (uuid) da instância');
      const [inst] = await ctx.db
        .select({ id: whatsappInstances.id })
        .from(whatsappInstances)
        .where(and(eq(whatsappInstances.tenantId, tenantId), eq(whatsappInstances.id, instanceId)));
      if (!inst) throw new AppError('UNPROCESSABLE', 'Instância não encontrada neste tenant');
      return recordInbound(ctx, tenantId, message, inst.id);
    },
  );

  app.post(
    '/messages',
    {
      schema: {
        ...meta,
        description: 'Agent-worker/gateway: registra mensagem de saída já enfileirada na OutboundQueue.',
        body: tenant.extend({
          conversationId: z.uuid(),
          author: z.enum(['ai', 'human']),
          authorUserId: z.uuid().optional(),
          type: z.enum(MESSAGE_TYPES).default('text'),
          text: z.string().max(4096).optional(),
          mediaUrl: z.string().max(2000).optional(),
          deliveryStatus: z.enum(DELIVERY_STATUSES).default('queued'),
          waMessageId: z.string().max(200).optional(),
        }),
        response: { 201: messageDto, ...errors },
      },
    },
    async (req, reply) => {
      const { tenantId, ...input } = req.body;
      if (input.author === 'ai') {
        // After a handoff the AI must stay silent: tell the agent-worker to stop.
        const conv = await getConversation(ctx, tenantId, input.conversationId);
        if (conv.status !== 'ai') throw new AppError('CONFLICT', 'Conversa não está com a IA', { status: conv.status });
      }
      return reply.status(201).send(await recordOutbound(ctx, tenantId, input));
    },
  );

  app.patch(
    '/messages/:id/delivery',
    {
      schema: {
        ...meta,
        description: 'Gateway: atualiza status de entrega (sent, delivered, read, failed, blocked).',
        params: z.object({ id: z.uuid() }),
        body: tenant.extend({ deliveryStatus: z.enum(DELIVERY_STATUSES), waMessageId: z.string().max(200).optional() }),
        response: { 200: messageDto, ...errors },
      },
    },
    async (req) => updateDelivery(ctx, req.body.tenantId, req.params.id, req.body),
  );

  app.get(
    '/conversations/:id',
    { schema: { ...meta, params: z.object({ id: z.uuid() }), querystring: tenant, response: { 200: conversationDto, ...errors } } },
    async (req) => getConversation(ctx, req.query.tenantId, req.params.id),
  );

  app.get(
    '/conversations/:id/messages',
    {
      schema: {
        ...meta,
        description: 'Agent-worker: últimas mensagens para montar o contexto (padrão 20).',
        params: z.object({ id: z.uuid() }),
        querystring: tenant.extend({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
        response: { 200: z.object({ items: z.array(messageDto) }), ...errors },
      },
    },
    async (req) => ({ items: await listMessages(ctx, req.query.tenantId, req.params.id, { limit: req.query.limit }) }),
  );

  app.get(
    '/contacts/:id',
    { schema: { ...meta, params: z.object({ id: z.uuid() }), querystring: tenant, response: { 200: contactDto, ...errors } } },
    async (req) => getContact(ctx, req.query.tenantId, req.params.id),
  );

  app.get(
    '/opportunities/:id',
    { schema: { ...meta, params: z.object({ id: z.uuid() }), querystring: tenant, response: { 200: opportunityDetailDto, ...errors } } },
    async (req) => getOpportunityDetail(ctx, req.query.tenantId, req.params.id),
  );

  app.patch(
    '/opportunities/:id/stage',
    {
      schema: {
        ...meta,
        description: 'Agent-worker (ex.: disqualify_lead) ou jobs. LOST/DISQUALIFIED exigem reason.',
        params: z.object({ id: z.uuid() }),
        body: tenant.extend({ stage: z.enum(PIPELINE_STAGES), reason: reasonText.optional(), actor: z.enum(['ai', 'system']).default('ai') }),
        response: { 200: opportunityDto, ...errors },
      },
    },
    async (req) => {
      const { tenantId, stage, reason, actor } = req.body;
      return changeStage(ctx, tenantId, req.params.id, { stage, reason }, { type: actor });
    },
  );

  app.patch(
    '/opportunities/:id/score',
    {
      schema: {
        ...meta,
        description: 'Agent-worker (score_lead).',
        params: z.object({ id: z.uuid() }),
        body: tenant.extend({ score: z.number().int().min(0).max(100) }),
        response: { 200: opportunityDto, ...errors },
      },
    },
    async (req) => updateOpportunity(ctx, req.body.tenantId, req.params.id, { score: req.body.score }),
  );

  app.put(
    '/opportunities/:id/qualifications/:field',
    {
      schema: {
        ...meta,
        description: 'Agent-worker (update_lead): grava um campo de qualificação com confiança.',
        params: z.object({ id: z.uuid(), field: qualificationField }),
        body: tenant.extend({ value: z.string().trim().min(1).max(1000), confidence: z.number().min(0).max(1) }),
        response: { 200: qualificationDto, ...errors },
      },
    },
    async (req) => {
      const { tenantId, value, confidence } = req.body;
      return upsertQualification(ctx, tenantId, req.params.id, { field: req.params.field, value, confidence });
    },
  );

  app.post(
    '/handoffs',
    {
      schema: {
        ...meta,
        description: 'Agent-worker (handoff_to_human): cria handoff, silencia a IA e publica handoff.created.',
        body: tenant.extend({
          opportunityId: z.uuid(),
          conversationId: z.uuid().optional(),
          reason: z.enum(HANDOFF_REASONS),
          summary: z.string().trim().min(1).max(4000),
        }),
        response: { 200: z.object({ handoff: handoffDto, created: z.boolean() }), ...errors },
      },
    },
    async (req) => {
      const { tenantId, ...input } = req.body;
      return createHandoff(ctx, tenantId, input);
    },
  );

  app.post(
    '/realtime',
    {
      schema: {
        ...meta,
        description: 'Gateway/workers: repassa um evento ao painel do tenant (ex.: instance.updated).',
        body: tenant.extend({ event: z.enum(REALTIME_EVENTS), payload: z.unknown() }),
        response: { 202: z.object({ ok: z.literal(true) }), ...errors },
      },
    },
    async (req, reply) => {
      // Reject here (400) instead of letting the bus silently drop a payload that does not match.
      const schema = REALTIME_PAYLOADS[req.body.event];
      if (schema && !schema.safeParse(req.body.payload).success) {
        throw new AppError('VALIDATION_ERROR', `payload inválido para ${req.body.event}`, { field: 'payload' });
      }
      ctx.realtime.emitToTenant(req.body.tenantId, req.body.event, req.body.payload);
      return reply.status(202).send({ ok: true as const });
    },
  );
};
