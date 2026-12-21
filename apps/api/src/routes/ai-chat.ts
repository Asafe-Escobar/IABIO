/**
 * Manager chat with the clinic database: the AI answers from a live tenant snapshot.
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { TextAiRunner } from '../services/clinical-ai.js';
import type { ServiceCtx } from '../services/context.js';
import { askDataChat, dataChatHistory } from '../services/data-chat.js';
import { authErrors, bearer } from './common.js';

export const aiChatRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; textAi: TextAiRunner }> = async (app, { ctx, textAi }) => {
  const pre = { preHandler: app.requireRole('admin', 'manager'), schema: { security: bearer, tags: ['ai'] } };
  app.get(
    '/ai/chat/history',
    {
      ...pre,
      schema: {
        ...pre.schema,
        description: 'Histórico do chat do gestor com o banco de dados (últimas 50 mensagens, mais antigas primeiro).',
        response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), role: z.enum(['user', 'assistant']), content: z.string(), createdAt: z.date() })) }), ...authErrors },
      },
    },
    async (req) => ({ items: await dataChatHistory(ctx.db, req.user.tenantId, req.user.id) }),
  );
  app.post(
    '/ai/chat',
    {
      ...pre,
      schema: {
        ...pre.schema,
        description: 'Pergunta em linguagem natural sobre os dados da instituição (equipe, pacientes, consultas, funil, financeiro, clínico). A IA responde apenas com base no resumo atual do banco.',
        body: z.object({ message: z.string().trim().min(1).max(1000) }),
        response: {
          200: z.object({ id: z.uuid(), answer: z.string(), sources: z.array(z.string()), followUps: z.array(z.string()), model: z.string(), createdAt: z.string() }),
          ...authErrors,
        },
      },
    },
    async (req) => askDataChat(ctx.db, textAi, req.user.tenantId, req.user.id, req.body.message),
  );
};
