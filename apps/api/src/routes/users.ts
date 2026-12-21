import { CLINICAL_SPECIALTIES, USER_ROLES } from '@crm/shared';
import { AppError, forbidden } from '../errors.js';
import { audit } from '../services/audit.js';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParam, managedUserDto } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { createUser, getVisibleUser, listUsers, updateUser } from '../services/users.js';
import { sendInvite } from '../services/account.js';
import { authErrors, bearer } from './common.js';

const password = z.string().min(1).max(256);
/** Only the super admin creates or promotes admins (the institution's master). */
const canGrantAdmin = (user: { platformAdminId?: string | undefined }) => !!user.platformAdminId;

export const userRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; appUrl: string }> = async (app, { ctx, appUrl }) => {
  const mailCtx = () => ({ db: ctx.db, mailer: app.mailer, appUrl, log: app.log });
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
          'Convida um usuário por e-mail (master: papéis manager/agent). O convidado define a própria senha pelo link ({APP_URL}/accept-invite?token=..., 7 dias, uso único); até aceitar, invitationPending=true e o login não passa. inviteSent=false se o e-mail falhou (reenvie com POST /users/{id}/invite).',
        body: z.object({
          name: z.string().trim().min(1).max(120),
          email: z.email().max(254),
          role: z.enum(USER_ROLES),
          clinicalDirector: z.boolean().optional(),
          patientContactId: z.uuid().optional(),
          clinicalSpecialty: z.enum(CLINICAL_SPECIALTIES).optional(),
        }),
        response: { 201: managedUserDto.extend({ inviteSent: z.boolean() }), ...authErrors },
      },
    },
    async (req, reply) => {
      if (req.body.role === 'admin' && !canGrantAdmin(req.user)) throw forbidden('Só o super admin cria masters');
      const user = await createUser(ctx, req.user.tenantId, req.body);
      await audit(ctx.db, { tenantId: req.user.tenantId, userId: req.user.id, platformAdminId: req.user.platformAdminId, action: 'user.invite', targetType: 'user', targetId: user.id, ip: req.ip, metadata: { role: user.role } });
      const inviteSent = await sendInvite(mailCtx(), user);
      return reply.status(201).send({ ...user, inviteSent });
    },
  );

  app.post(
    '/users/:id/invite',
    {
      preHandler: [app.requireRole('admin'), app.rateLimit({ max: 10, timeWindow: '1 hour', keyGenerator: (req) => `invite:${(req.params as { id?: string }).id ?? ''}` })],
      schema: {
        tags,
        security: bearer,
        description: 'Reenvia o convite (o link anterior deixa de valer). 409 se o usuário já aceitou.',
        params: idParam,
        response: { 202: z.object({ inviteSent: z.boolean() }), ...authErrors },
      },
    },
    async (req, reply) => {
      const target = await getVisibleUser(ctx, req.user.tenantId, req.params.id);
      if (target.role === 'admin' && !canGrantAdmin(req.user)) throw forbidden('Só o super admin convida masters');
      const inviteSent = await sendInvite(mailCtx(), target);
      await audit(ctx.db, { tenantId: req.user.tenantId, userId: req.user.id, platformAdminId: req.user.platformAdminId, action: 'user.invite', targetType: 'user', targetId: target.id, ip: req.ip, metadata: { resend: true } });
      return reply.status(202).send({ inviteSent });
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
