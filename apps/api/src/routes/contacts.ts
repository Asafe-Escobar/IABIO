import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { contactDto, idParam, opportunityDto, page, pagination } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { createContact, deleteContact, getContact, listContacts, updateContact } from '../services/contacts.js';
import { logAccess } from '../services/access-logs.js';
import { accessClient, authErrors, bearer } from './common.js';

const tags = z.array(z.string().trim().min(1).max(40)).max(30);

export const contactRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const meta = { tags: ['contacts'], security: bearer };

  app.get(
    '/contacts',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        querystring: pagination.extend({ q: z.string().trim().min(1).max(100).optional(), tag: z.string().max(40).optional() }),
        response: { 200: page(contactDto), ...authErrors },
      },
    },
    async (req) => listContacts(ctx, req.user.tenantId, req.query),
  );

  app.post(
    '/contacts',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        description: 'Cria contato manual (com oportunidade NEW). 409 se o telefone já existe no tenant.',
        body: z.object({
          phone: z.string().min(8).max(32),
          name: z.string().trim().max(120).optional(),
          email: z.email().max(254).optional(),
          city: z.string().trim().max(120).optional(),
          tags: tags.optional(),
        }),
        response: { 201: z.object({ contact: contactDto, opportunity: opportunityDto }), ...authErrors },
      },
    },
    async (req, reply) => {
      const r = await createContact(ctx, req.user.tenantId, req.body);
      return reply.status(201).send({ contact: r.contact, opportunity: r.opportunity });
    },
  );

  app.get(
    '/contacts/:id',
    { preHandler: app.authenticate, schema: { ...meta, params: idParam, response: { 200: contactDto, ...authErrors } } },
    async (req) => {
      const contact = await getContact(ctx, req.user.tenantId, req.params.id);
      await logAccess(ctx.db, req.user.tenantId, accessClient(req), 'view', 'contact', contact.id);
      return contact;
    },
  );

  app.patch(
    '/contacts/:id',
    {
      preHandler: app.authenticate,
      schema: {
        ...meta,
        description: 'Telefone e consentimento não são editáveis. optedOut só aceita true (opt-out é permanente).',
        params: idParam,
        body: z
          .object({
            name: z.string().trim().max(120).nullable().optional(),
            email: z.email().max(254).nullable().optional(),
            city: z.string().trim().max(120).nullable().optional(),
            tags: tags.optional(),
            optedOut: z.literal(true).optional(),
          })
          .strict(),
        response: { 200: contactDto, ...authErrors },
      },
    },
    async (req) => updateContact(ctx, req.user.tenantId, req.params.id, req.body),
  );

  app.delete(
    '/contacts/:id',
    {
      preHandler: app.requireRole('admin'),
      schema: { ...meta, description: 'Exclusão a pedido do titular (LGPD).', params: idParam, response: { 204: z.null(), ...authErrors } },
    },
    async (req, reply) => {
      await deleteContact(ctx, req.user.tenantId, req.params.id, accessClient(req));
      req.log.info({ contactId: req.params.id, userId: req.user.id }, 'contact deleted (LGPD)');
      return reply.status(204).send(null);
    },
  );
};
