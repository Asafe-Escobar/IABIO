import { USER_ROLES } from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParam, userDto } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { createUser, getUser, listUsers, updateUser } from '../services/users.js';
import { authErrors, bearer } from './common.js';

const password = z.string().min(10).max(256);

export const userRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const tags = ['users'];
  app.get(
    '/users',
    { preHandler: app.requireRole('admin', 'manager'), schema: { tags, security: bearer, response: { 200: z.object({ items: z.array(userDto) }), ...authErrors } } },
    async (req) => ({ items: await listUsers(ctx, req.user.tenantId) }),
  );

  app.post(
    '/users',
    {
      preHandler: app.requireRole('admin'),
      schema: {
        tags,
        security: bearer,
        body: z.object({ name: z.string().trim().min(1).max(120), email: z.email().max(254), password, role: z.enum(USER_ROLES) }),
        response: { 201: userDto, ...authErrors },
      },
    },
    async (req, reply) => reply.status(201).send(await createUser(ctx, req.user.tenantId, req.body)),
  );

  app.get(
    '/users/:id',
    { preHandler: app.requireRole('admin', 'manager'), schema: { tags, security: bearer, params: idParam, response: { 200: userDto, ...authErrors } } },
    async (req) => getUser(ctx, req.user.tenantId, req.params.id),
  );

  app.patch(
    '/users/:id',
    {
      preHandler: app.requireRole('admin'),
      schema: {
        tags,
        security: bearer,
        params: idParam,
        body: z.object({
          name: z.string().trim().min(1).max(120).optional(),
          role: z.enum(USER_ROLES).optional(),
          active: z.boolean().optional(),
          password: password.optional(),
        }),
        response: { 200: userDto, ...authErrors },
      },
    },
    async (req) => {
      const user = await updateUser(ctx, req.user.tenantId, req.params.id, req.body);
      // Role/active/password changes apply now, not when the token expires.
      app.invalidateUser(user.id);
      if (req.body.role !== undefined || req.body.active !== undefined || req.body.password !== undefined) {
        ctx.realtime.disconnectUser(user.id);
      }
      return user;
    },
  );
};
