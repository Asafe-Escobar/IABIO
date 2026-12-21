import { CLINICAL_SPECIALTIES, USER_ROLES } from '@crm/shared';
import { AppError, forbidden } from '../errors.js';
import { audit } from '../services/audit.js';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParam, managedUserDto } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { createUser, getVisibleUser, listUsers, updateUser } from '../services/users.js';
import { authErrors, bearer } from './common.js';

const password = z.string().min(1).max(256);
/** Only the super admin creates or promotes admins (the institution's master). */
const canGrantAdmin = (user: { platformAdminId?: string | undefined }) => !!user.platformAdminId;

export const userRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const tags = ['users'];
  app.get(
    '/users',
    { preHandler: app.requireRole('admin', 'manager'), schema: { tags, security: bearer, response: { 200: z.object({ items: z.array(managedUserDto) }), ...authErrors } } },
    async (req) => ({ items: await listUsers(ctx, req.user.tenantId) }),
  );

  app.post(
    '/users',
    {
      preHandler: app.requireRole('admin'),
      schema: {
        tags,
        security: bearer,
        description:
          'Convida um usuário (master: papéis manager/agent). Sem password, gera uma senha temporária devolvida uma única vez em temporaryPassword; o usuário troca no primeiro acesso.',
        body: z.object({
          name: z.string().trim().min(1).max(120),
          email: z.email().max(254),
          password: password.optional(),
          role: z.enum(USER_ROLES),
          clinicalDirector: z.boolean().optional(),
          patientContactId: z.uuid().optional(),
          clinicalSpecialty: z.enum(CLINICAL_SPECIALTIES).optional(),
        }),
        response: { 201: managedUserDto.extend({ temporaryPassword: z.string().optional() }), ...authErrors },
      },
    },
    async (req, reply) => {
      if (req.body.role === 'admin' && !canGrantAdmin(req.user)) throw forbidden('Só o super admin cria masters');
      const user = await createUser(ctx, req.user.tenantId, req.body);
      await audit(ctx.db, { tenantId: req.user.tenantId, userId: req.user.id, platformAdminId: req.user.platformAdminId, action: 'user.invite', targetType: 'user', targetId: user.id, ip: req.ip, metadata: { role: user.role } });
      return reply.status(201).send(user);
    },
  );

  app.get(
    '/users/:id',
    { preHandler: app.requireRole('admin', 'manager'), schema: { tags, security: bearer, params: idParam, response: { 200: managedUserDto, ...authErrors } } },
    async (req) => getVisibleUser(ctx, req.user.tenantId, req.params.id),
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
          clinicalSpecialty: z.enum(CLINICAL_SPECIALTIES).optional(),
          clinicalDirector: z.boolean().optional(),
        }),
        response: { 200: managedUserDto, ...authErrors },
      },
    },
    async (req) => {
      const target = await getVisibleUser(ctx, req.user.tenantId, req.params.id);
      if (!canGrantAdmin(req.user) && (req.body.role === 'admin' || (target.role === 'admin' && target.id !== req.user.id))) {
        throw forbidden('Só o super admin altera masters');
      }
      if ((req.body.clinicalSpecialty !== undefined || req.body.clinicalDirector !== undefined) && (req.body.role ?? target.role) !== 'doctor') {
        throw new AppError('UNPROCESSABLE', 'Especialidade clínica e direção clínica valem apenas para profissionais clínicos (papel doctor)');
      }
      const user = await updateUser(ctx, req.user.tenantId, req.params.id, req.body);
      await audit(ctx.db, {
        tenantId: req.user.tenantId,
        userId: req.user.id,
        platformAdminId: req.user.platformAdminId,
        action: req.body.active === false ? 'user.deactivate' : 'user.update',
        targetType: 'user',
        targetId: user.id,
        ip: req.ip,
        metadata: { fields: Object.keys(req.body).filter((k) => k !== 'password') },
      });
      // Role/active/password changes apply now, not when the token expires.
      app.invalidateUser(user.id);
      if (req.body.role !== undefined || req.body.active !== undefined || req.body.password !== undefined) {
        ctx.realtime.disconnectUser(user.id);
      }
      return user;
    },
  );
};
