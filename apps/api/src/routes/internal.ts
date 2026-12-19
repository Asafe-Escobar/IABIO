/**
 * Internal API for gateway and agent-worker (§4: modules talk only via queue or internal API).
 * Auth: INTERNAL_API_TOKEN. These callers act on behalf of the system, so the tenant comes in
 * the request; every query is still scoped by it, and resources of other tenants are 404.
 * Never exposed outside the internal network (reverse proxy must not route /internal).
 */
import { BlockList, isIP, isIPv6 } from 'node:net';
import { and, eq, searchKnowledge, similarBrainExamples, whatsappInstances } from '@crm/db';
import {
  AGENT_RUN_STATUSES,
  CONTACT_MEMORY_KEY_PATTERN,
  DELIVERY_STATUSES,
  HANDOFF_REASONS,
  MESSAGE_TYPES,
  PIPELINE_STAGES,
  REVIEWER_VERDICTS,
  inboundMessageSchema,
} from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, errorResponseSchema } from '../errors.js';
import { REALTIME_EVENTS, REALTIME_PAYLOADS } from '../plugins/realtime.js';
import { conversationDto, handoffDto, messageDto, opportunityDetailDto, opportunityDto, qualificationDto, reasonText } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { getContact } from '../services/contacts.js';
import { getConversation, listMessages, recordInbound, recordOutbound, updateDelivery } from '../services/conversations.js';
import { createHandoff } from '../services/handoffs.js';
import { enqueueReplies, getConversationContext, recordAgentRun, updateSummary } from '../services/agent.js';
import { upsertMemories } from '../services/brain.js';
import { getAgentSettings, type ConnectorDeps } from '../services/connectors.js';
import { applySubmission, getSubmissionForWorker } from '../services/onboarding.js';
import { addEvidence, createMinedEntry, learningConversations, learningTenants, similarEntries } from '../services/learning.js';
import { BRAIN_ENTRY_TYPES, BRAIN_EXAMPLE_OUTCOMES } from '@crm/shared';
import { agentProfileBody } from '../schemas.js';
import { changeStage, getOpportunityDetail, updateOpportunity, upsertQualification } from '../services/opportunities.js';
import { contactDto, contactMemoryDto, idParam } from '../schemas.js';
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

export const internalRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; connectors: ConnectorDeps; allowedCidrs: string[] }> = async (app, { ctx, connectors, allowedCidrs }) => {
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

  // ------------------------------------------------------------------ agent-worker (docs/agent-brain.md)
  const embedding = z.array(z.number().finite()).length(1024);

  app.get(
    '/conversations/:id/context',
    { schema: { ...meta, description: 'Contexto do turno: perfil, playbook, contato e memórias, oportunidade, histórico e sinais.', params: idParam, querystring: tenant } },
    async (req) => getConversationContext(ctx, req.query.tenantId, req.params.id),
  );

  app.post(
    '/knowledge/search',
    {
      schema: {
        ...meta,
        description: 'search_knowledge: trechos de documentos ativos + fatos aprovados, por similaridade (embedding Voyage 1024).',
        body: tenant.extend({ embedding, limit: z.number().int().min(1).max(10).default(5), minSimilarity: z.number().min(-1).max(1).optional() }),
      },
    },
    async (req) => {
      const { tenantId, embedding: e, limit, minSimilarity } = req.body;
      const hits = await searchKnowledge(ctx.db, { tenantId, embedding: e, limit, ...(minSimilarity !== undefined ? { minSimilarity } : {}) });
      return { items: hits.map((h) => ({ kind: h.kind, id: h.id, docId: h.docId, title: h.title, content: h.content, similarity: h.similarity })) };
    },
  );

  app.post(
    '/brain/examples/search',
    { schema: { ...meta, description: 'Exemplos ativos mais parecidos com a conversa.', body: tenant.extend({ embedding, limit: z.number().int().min(1).max(5).default(3) }) } },
    async (req) => {
      const hits = await similarBrainExamples(ctx.db, { tenantId: req.body.tenantId, embedding: req.body.embedding, limit: req.body.limit });
      return { items: hits.map((h) => ({ id: h.id, content: h.content, outcome: h.outcome, similarity: h.similarity })) };
    },
  );

  app.post(
    '/agent-runs',
    {
      schema: {
        ...meta,
        body: tenant.extend({
          conversationId: z.uuid(),
          opportunityId: z.uuid().optional(),
          triggerMessageId: z.uuid().optional(),
          status: z.enum(AGENT_RUN_STATUSES),
          model: z.string().max(100).optional(),
          promptVersion: z.string().min(1).max(100),
          brainVersion: z.number().int().min(1).nullable().optional(),
          agentProfileVersion: z.number().int().min(1).nullable().optional(),
          toolCalls: z
            .array(
              z.object({
                name: z.string().min(1).max(200),
                ok: z.boolean().optional(),
                input: z.unknown().optional(),
                output: z.unknown().optional(),
                error: z.string().max(2000).optional(),
                latencyMs: z.number().int().min(0).optional(),
              }),
            )
            .max(50)
            .default([]),
          output: z.string().max(20_000).optional(),
          thinking: z.string().max(50_000).optional(),
          reviewerVerdict: z.enum(REVIEWER_VERDICTS).optional(),
          reviewerReason: z.string().max(2000).optional(),
          attempts: z.number().int().min(1).max(10).default(1),
          error: z.string().max(5000).optional(),
          inputTokens: z.number().int().min(0).default(0),
          outputTokens: z.number().int().min(0).default(0),
          cacheReadTokens: z.number().int().min(0).default(0),
          cacheWriteTokens: z.number().int().min(0).default(0),
          costUsd: z.number().min(0).default(0),
          latencyMs: z.number().int().min(0).optional(),
        }).refine((b) => b.status !== 'error' || !!b.error, { message: 'status error exige o campo error', path: ['error'] }),
        response: { 201: z.object({ id: z.uuid() }), ...errors },
      },
    },
    async (req, reply) => {
      const { tenantId, toolCalls, ...input } = req.body;
      const calls = toolCalls.map(({ ok, input: i, ...c }) => ({ ...c, input: i ?? null, ...(ok === false && !c.error ? { error: 'failed' } : {}) }));
      return reply.status(201).send(await recordAgentRun(ctx, tenantId, { ...input, toolCalls: calls }));
    },
  );

  app.put(
    '/contacts/:id/memories',
    {
      schema: {
        ...meta,
        description: 'Extrator: upsert por key. Não sobrescreve o que um humano escreveu. Devolve a lista atualizada.',
        params: idParam,
        body: tenant.extend({
          memories: z
            .array(
              z.object({
                key: z.string().regex(CONTACT_MEMORY_KEY_PATTERN),
                value: z.string().trim().min(1).max(1000),
                confidence: z.number().min(0).max(1),
                sourceMessageId: z.uuid().optional(),
              }),
            )
            .min(1)
            .max(50),
        }),
        response: { 200: z.object({ items: z.array(contactMemoryDto) }), ...errors },
      },
    },
    async (req) => ({ items: await upsertMemories(ctx, req.body.tenantId, req.params.id, req.body.memories, 'extractor') }),
  );

  app.patch(
    '/conversations/:id/summary',
    {
      schema: {
        ...meta,
        params: idParam,
        body: tenant.extend({ summary: z.string().trim().min(1).max(20_000), summarizedUntilMessageId: z.uuid() }),
        response: { 200: conversationDto, ...errors },
      },
    },
    async (req) => updateSummary(ctx, req.body.tenantId, req.params.id, req.body),
  );

  app.post(
    '/conversations/:id/replies',
    {
      schema: {
        ...meta,
        description:
          'Resposta da IA (1 a 3 bolhas): grava como queued e enfileira no gateway via outbox; conta 1 turno. Mesmo dedupeKey = mesmas mensagens (created false). 409 conversa sem IA ou limite de turnos; 422 opt-out.',
        params: idParam,
        body: tenant.extend({
          messages: z.array(z.string().trim().min(1).max(4096)).min(1).max(3),
          dedupeKey: z.string().min(1).max(200),
          agentRunId: z.uuid().optional(),
          triggerMessageId: z.uuid().optional(),
        }),
        response: { 200: z.object({ messageIds: z.array(z.uuid()), created: z.boolean() }), ...errors },
      },
    },
    async (req) => {
      const { tenantId, ...input } = req.body;
      return enqueueReplies(ctx, tenantId, req.params.id, input);
    },
  );

  // ------------------------------------------------------------------ connectors / onboarding (agent-worker)
  app.get(
    '/tenants/:tenantId/agent-settings',
    {
      schema: {
        ...meta,
        description: 'Configuração de IA do tenant com credenciais DECIFRADAS (só rede interna; não logar). Só servidores MCP ligados e ferramentas ligadas.',
        params: z.object({ tenantId: z.uuid() }),
      },
    },
    async (req, reply) => {
      reply.header('cache-control', 'no-store');
      return getAgentSettings(ctx, connectors, req.params.tenantId);
    },
  );

  app.get(
    '/onboarding/submissions/:id',
    { schema: { ...meta, description: 'Envio do formulário com as respostas (job onboarding.submitted).', params: idParam, querystring: tenant } },
    async (req) => getSubmissionForWorker(ctx.db, req.query.tenantId, req.params.id),
  );

  const applyEntry = z.object({ title: z.string().trim().min(1).max(500), content: z.string().trim().min(1).max(10_000), embedding });
  app.post(
    '/onboarding/submissions/:id/apply',
    {
      schema: {
        ...meta,
        description:
          'Aplica o envio numa transação: perfil n+1 ativo, fatos/playbook aprovados (aposenta os do envio anterior), versão do cérebro ativa e processed_at. Idempotente.',
        params: idParam,
        body: tenant.extend({
          profile: agentProfileBody,
          handoffThreshold: z.number().int().min(0).max(100).optional(),
          timezone: z.string().min(1).max(64).optional(),
          facts: z.array(applyEntry).max(500).default([]),
          playbook: z.array(applyEntry).max(200).default([]),
        }),
      },
    },
    async (req) => {
      const { tenantId, ...input } = req.body;
      return applySubmission(ctx, tenantId, req.params.id, input);
    },
  );

  // ------------------------------------------------------------------ learning (daily mining)
  app.get(
    '/learning/tenants',
    { schema: { ...meta, description: 'Tenants com a IA ligada e suas configurações de aprendizado.' } },
    async () => ({ items: await learningTenants(ctx.db) }),
  );

  app.get(
    '/learning/conversations',
    {
      schema: {
        ...meta,
        description: 'Conversas do dia (fuso do tenant) encerradas ou com mudança de etapa, até 50, sem telefone/e-mail/nome.',
        querystring: tenant.extend({ day: z.iso.date() }),
      },
    },
    async (req) => learningConversations(ctx.db, req.query.tenantId, req.query.day),
  );

  const minedEvidence = z.object({
    conversationIds: z.array(z.uuid()).max(500),
    conversations: z.number().int().min(0),
    positive: z.number().int().min(0),
  });

  app.post(
    '/brain/entries/similar',
    {
      schema: {
        ...meta,
        description: 'Entradas propostas/aprovadas mais parecidas (deduplicação da mineração).',
        body: tenant.extend({ embedding, types: z.array(z.enum(BRAIN_ENTRY_TYPES)).min(1), limit: z.number().int().min(1).max(5).default(5) }),
      },
    },
    async (req) => ({ items: await similarEntries(ctx.db, req.body.tenantId, req.body.embedding, req.body.types, req.body.limit) }),
  );

  app.post(
    '/brain/entries',
    {
      schema: {
        ...meta,
        description: 'Nova entrada minerada (status proposed). Com `example`, cria o exemplo ligado (ativo só após aprovação).',
        body: tenant.extend({
          type: z.enum(BRAIN_ENTRY_TYPES),
          title: z.string().trim().min(1).max(500),
          content: z.string().trim().min(1).max(10_000),
          embedding,
          evidence: minedEvidence,
          example: z.object({ outcome: z.enum(BRAIN_EXAMPLE_OUTCOMES), sourceConversationId: z.uuid() }).optional(),
        }),
      },
    },
    async (req, reply) => {
      const { tenantId, ...input } = req.body;
      return reply.code(201).send(await createMinedEntry(ctx, tenantId, input));
    },
  );

  app.post(
    '/brain/entries/:id/evidence',
    {
      schema: {
        ...meta,
        description: 'Soma evidência. `approve` só vale para playbook/example com aprendizado `auto` (mesmo caminho do painel, sem humano).',
        params: idParam,
        body: tenant.extend({
          conversationIds: z.array(z.uuid()).max(500),
          counts: z.object({ conversations: z.number().int().min(0), positive: z.number().int().min(0) }),
          approve: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      const { tenantId, ...input } = req.body;
      return addEvidence(ctx, tenantId, req.params.id, input);
    },
  );
};
