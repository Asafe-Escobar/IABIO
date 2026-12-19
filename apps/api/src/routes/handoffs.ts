import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { handoffDto, idParam, page, pagination } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { acceptHandoff, listHandoffs } from '../services/handoffs.js';
import { authErrors, bearer } from './common.js';

export const handoffRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const meta = { tags: ['handoffs'], security: bearer };

  app.get(
    '/handoffs',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        querystring: pagination.extend({ scope: z.enum(['pending', 'mine', 'accepted', 'all']).default('pending') }),
        response: { 200: page(handoffDto), ...authErrors },
      },
    },
    async (req) => listHandoffs(ctx, req.user.tenantId, req.user.id, req.query),
  );

  app.post(
    '/handoffs/:id/accept',
    {
      preHandler: app.authenticate,
      schema: { ...meta, description: 'Atendente aceita o lead: vira dono, conversa fica com humano, etapa WITH_HUMAN.', params: idParam, response: { 200: handoffDto, ...authErrors } },
    },
    async (req) => acceptHandoff(ctx, req.user.tenantId, req.params.id, req.user),
  );
};
