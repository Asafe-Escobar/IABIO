import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParam, knowledgeDocDto, page, pagination } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { createDoc, deleteDoc, getDoc, listDocs, updateDoc } from '../services/knowledge.js';
import { accessClient, authErrors, bearer } from './common.js';

const docBody = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().min(1).max(200_000),
  sourceUrl: z.url({ protocol: /^https?$/, hostname: z.regexes.domain }).max(2000).nullable().optional(),
  active: z.boolean().optional(),
});

export const knowledgeRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const meta = { tags: ['knowledge'], security: bearer };
  const writers = app.requireRole('admin', 'manager');

  app.get(
    '/knowledge-docs',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        querystring: pagination.extend({ q: z.string().trim().min(1).max(100).optional(), active: z.stringbool().optional() }),
        response: { 200: page(knowledgeDocDto), ...authErrors },
      },
    },
    async (req) => listDocs(ctx, req.user.tenantId, req.query),
  );

  app.get(
    '/knowledge-docs/:id',
    { preHandler: app.authenticate, schema: { ...meta, params: idParam, response: { 200: knowledgeDocDto, ...authErrors } } },
    async (req) => getDoc(ctx, req.user.tenantId, req.params.id),
  );

  app.post(
    '/knowledge-docs',
    { preHandler: writers, schema: { ...meta, body: docBody, response: { 201: knowledgeDocDto, ...authErrors } } },
    async (req, reply) => reply.status(201).send(await createDoc(ctx, req.user.tenantId, req.body)),
  );

  app.patch(
    '/knowledge-docs/:id',
    { preHandler: writers, schema: { ...meta, params: idParam, body: docBody.partial(), response: { 200: knowledgeDocDto, ...authErrors } } },
    async (req) => updateDoc(ctx, req.user.tenantId, req.params.id, req.body),
  );

  app.delete(
    '/knowledge-docs/:id',
    { preHandler: writers, schema: { ...meta, params: idParam, response: { 204: z.null(), ...authErrors } } },
    async (req, reply) => {
      await deleteDoc(ctx, req.user.tenantId, req.params.id, accessClient(req));
      return reply.status(204).send(null);
    },
  );
};
