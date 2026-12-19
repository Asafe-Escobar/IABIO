import { CONVERSATION_STATUSES } from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { conversationDto, conversationListItemDto, handoffDto, idParam, messageDto, messageView, page, pagination } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { manualHandoff } from '../services/handoffs.js';
import { suggestReply, type PlaygroundDeps } from '../services/playground.js';
import { conversationCounts, getConversation, listConversations, listMessages, sendHumanMessage, setConversationStatus } from '../services/conversations.js';
import { logAccess } from '../services/access-logs.js';
import { accessClient, authErrors, bearer } from './common.js';

/** Each sandbox turn calls Claude: per user, shared with the playground. */
export const SANDBOX_LIMIT = { max: 10, timeWindow: 60_000 };

export const conversationRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; playground: PlaygroundDeps }> = async (app, { ctx, playground }) => {
  app.post(
    '/conversations/:id/handoff',
    {
      preHandler: app.authenticate,
      schema: {
        tags: ['conversations'],
        security: bearer,
        description: 'Transferir para atendente: cria o handoff (motivo manual_takeover) e silencia a IA. Idempotente enquanto houver um pendente.',
        params: idParam,
        body: z.object({ summary: z.string().trim().max(2000).optional() }).default({}),
        response: { 200: z.object({ handoff: handoffDto, created: z.boolean() }), ...authErrors },
      },
    },
    async (req) => manualHandoff(ctx, req.user.tenantId, req.params.id, req.body.summary),
  );

  app.post(
    '/conversations/:id/suggestion',
    {
      preHandler: [app.authenticate, app.rateLimit({ ...SANDBOX_LIMIT, keyGenerator: (req) => `sandbox:${req.user.id}` })],
      schema: {
        tags: ['conversations'],
        security: bearer,
        description: 'Sugestão da IA (copiloto): gera a resposta para a última mensagem do lead, sem enviar nem gravar.',
        params: idParam,
        response: {
          200: z.object({ suggestion: z.string().nullable(), status: z.enum(['replied', 'handoff', 'skipped']), skipReason: z.string().optional() }),
          ...authErrors,
        },
      },
    },
    async (req) => suggestReply(ctx, playground, req.user.tenantId, req.params.id),
  );

  const meta = { tags: ['conversations'], security: bearer };

  app.get(
    '/conversations',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        description: 'Inbox: cada item traz o contato e a última mensagem. `q` busca por nome ou telefone do contato.',
        querystring: pagination.extend({
          status: z.enum(CONVERSATION_STATUSES).optional(),
          contactId: z.uuid().optional(),
          q: z.string().trim().min(1).max(100).optional(),
          view: z.enum(['waiting', 'mine']).optional(),
        }),
        response: { 200: page(conversationListItemDto), ...authErrors },
      },
    },
    async (req) => listConversations(ctx, req.user.tenantId, { ...req.query, userId: req.user.id }),
  );

  app.get(
    '/conversations/counts',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        description: 'Contadores das abas do inbox (conversas não encerradas).',
        response: { 200: z.object({ all: z.number().int(), ai: z.number().int(), waiting: z.number().int(), mine: z.number().int() }), ...authErrors },
      },
    },
    async (req) => conversationCounts(ctx, req.user.tenantId, req.user.id),
  );

  app.get(
    '/conversations/:id',
    { preHandler: app.authenticate, schema: { ...meta, params: idParam, response: { 200: conversationDto, ...authErrors } } },
    async (req) => {
      const conv = await getConversation(ctx, req.user.tenantId, req.params.id);
      // LGPD §11: access audit (ids only).
      await logAccess(ctx.db, req.user.tenantId, accessClient(req), 'view', 'conversation', conv.id);
      return conv;
    },
  );

  app.patch(
    '/conversations/:id/status',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        description: '`human` = atendente assume (IA silencia); `ai` = devolve para a IA; `closed` = encerra.',
        params: idParam,
        body: z.object({ status: z.enum(CONVERSATION_STATUSES) }),
        response: { 200: conversationDto, ...authErrors },
      },
    },
    async (req) =>
      setConversationStatus(ctx, req.user.tenantId, req.params.id, req.body.status, { type: 'human', userId: req.user.id, role: req.user.role }, accessClient(req)),
  );

  app.get(
    '/conversations/:id/messages',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        description: 'Mensagens em ordem cronológica. Paginação para trás com `before` (createdAt da mais antiga recebida).',
        params: idParam,
        querystring: z.object({ limit: pagination.shape.limit, before: z.iso.datetime({ offset: true }).transform((s) => new Date(s)).optional() }),
        response: { 200: z.object({ items: z.array(messageDto) }), ...authErrors },
      },
    },
    async (req) => {
      const items = await listMessages(ctx, req.user.tenantId, req.params.id, req.query);
      await logAccess(ctx.db, req.user.tenantId, accessClient(req), 'view', 'conversation', req.params.id);
      return { items: items.map(messageView) };
    },
  );

  app.post(
    '/conversations/:id/messages',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        description: 'Atendente envia texto. Vai para a OutboundQueue do gateway (regras da seção 3); nunca é enviado direto.',
        params: idParam,
        body: z.object({ text: z.string().trim().min(1).max(4096) }),
        response: { 202: messageDto, ...authErrors },
      },
    },
    async (req, reply) =>
      reply
        .status(202)
        .send(messageView(await sendHumanMessage(ctx, req.user.tenantId, req.params.id, { type: 'human', userId: req.user.id, role: req.user.role }, req.body.text, accessClient(req)))),
  );
};
