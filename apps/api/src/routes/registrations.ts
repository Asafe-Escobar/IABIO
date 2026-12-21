/**
 * Professional registration (public signup per clinic) and the manager's approval queue.
 */
import { CLINICAL_SPECIALTIES, PROFESSIONAL_REGISTRATION_STATUSES } from '@crm/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { idParam, managedUserDto } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import {
  approveProfessionalRegistration,
  listProfessionalRegistrations,
  findPublicInstitution,
  registerProfessional,
  rejectProfessionalRegistration,
} from '../services/professional-registrations.js';
import { authErrors, bearer } from './common.js';

const nullableText = z.string().nullable();
const regDto = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  name: z.string(),
  email: z.string(),
  specialty: z.enum(CLINICAL_SPECIALTIES),
  registry: z.string(),
  phone: nullableText,
  status: z.enum(PROFESSIONAL_REGISTRATION_STATUSES),
  rejectionReason: nullableText,
  reviewedBy: z.uuid().nullable(),
  reviewedAt: z.date().nullable(),
  createdUserId: z.uuid().nullable(),
  createdAt: z.date(),
  updatedAt: z.date(),
});

export const registrationRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  const signupLimit = [
    app.rateLimit({ max: 10, timeWindow: '15 minutes', keyGenerator: (req) => `signup-ip:${req.ip}` }),
    app.rateLimit({
      max: 3,
      timeWindow: '1 hour',
      keyGenerator: (req) => `signup-email:${String((req.body as { email?: unknown } | undefined)?.email ?? '').trim().toLowerCase()}`,
    }),
  ];
  app.get(
    '/public/institutions',
    {
      preHandler: app.rateLimit({ max: 30, timeWindow: '15 minutes', keyGenerator: (req) => `institutions-ip:${req.ip}` }),
      schema: {
        tags: ['public'],
        description: 'Instituição do link de cadastro de profissionais, pelo slug (0 ou 1 item). Não lista as instituições.',
        querystring: z.object({ slug: z.string().trim().min(1).max(80) }),
        response: { 200: z.object({ items: z.array(z.object({ id: z.uuid(), name: z.string(), slug: z.string() })) }) },
      },
    },
    async (req) => ({ items: await findPublicInstitution(ctx.db, req.query.slug) }),
  );

  app.post(
    '/public/professional-registration',
    {
      preHandler: signupLimit,
      schema: {
        tags: ['public'],
        description:
          'Cadastro público de profissional da clínica (médico, nutricionista, enfermeiro, fisioterapeuta). Fica pendente até o gestor liberar; ao aprovar, o login usa o e-mail e a senha definidos aqui. Responde 202 {status:pending} sempre, mesmo se o e-mail já existir (não revela cadastros).',
        body: z.object({
          tenantId: z.uuid(),
          name: z.string().trim().min(2).max(120),
          email: z.email().max(254),
          password: z.string().min(1).max(256),
          specialty: z.enum(CLINICAL_SPECIALTIES),
          registry: z.string().trim().min(3).max(40),
          phone: z.string().trim().max(30).optional(),
        }),
        response: { 202: z.object({ status: z.literal('pending') }), ...authErrors },
      },
    },
    async (req, reply) => reply.status(202).send(await registerProfessional(ctx.db, req.body)),
  );

  const manager = { preHandler: app.requireRole('admin', 'manager'), schema: { security: bearer } };
  app.get(
    '/professional-registrations',
    {
      ...manager,
      schema: {
        ...manager.schema,
        tags: ['users'],
        description: 'Fila de cadastros de profissionais da instituição (padrão: pendentes) para o gestor liberar ou rejeitar.',
        querystring: z.object({ status: z.enum(PROFESSIONAL_REGISTRATION_STATUSES).default('pending') }),
        response: { 200: z.object({ items: z.array(regDto) }), ...authErrors },
      },
    },
    async (req) => ({ items: await listProfessionalRegistrations(ctx.db, req.user.tenantId, req.query.status) }),
  );
  app.post(
    '/professional-registrations/:id/approve',
    {
      ...manager,
      schema: {
        ...manager.schema,
        tags: ['users'],
        description: 'Gestor libera o cadastro: cria o profissional clínico com a especialidade e a senha escolhidas no cadastro.',
        params: idParam,
        response: { 200: managedUserDto, ...authErrors },
      },
    },
    async (req) => approveProfessionalRegistration(ctx.db, req.user.tenantId, req.params.id, req.user.id),
  );
  app.post(
    '/professional-registrations/:id/reject',
    {
      ...manager,
      schema: {
        ...manager.schema,
        tags: ['users'],
        description: 'Gestor rejeita o cadastro (motivo opcional).',
        params: idParam,
        body: z.object({ reason: z.string().trim().max(500).optional() }).nullish(),
        response: { 200: z.object({ id: z.uuid(), status: z.enum(PROFESSIONAL_REGISTRATION_STATUSES) }), ...authErrors },
      },
    },
    async (req) => rejectProfessionalRegistration(ctx.db, req.user.tenantId, req.params.id, req.user.id, req.body?.reason),
  );
};
