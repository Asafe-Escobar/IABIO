/**
 * Super admin (platform) routes: institutions, their master, entering a tenant, metrics and the
 * audit trail. Every request here is recorded in audit_log (hook in app.ts).
 */
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { ServiceCtx } from '../services/context.js';
import { sendInvite } from '../services/account.js';
import {
  audit,
  createMaster,
  createTenant,
  ensureProxyUser,
  getPlatformAdmin,
  getTenant,
  listAudit,
  listTenants,
  platformMetrics,
  tenantView,
  updateTenant,
} from '../services/platform.js';
import { idParam, page, pagination, tenantStatusDto, userDto } from '../schemas.js';
import { authErrors, bearer } from './common.js';

const tenantDto = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    timezone: z.string(),
    status: tenantStatusDto,
    suspendedAt: z.date().nullable(),
    suspendedReason: z.string().nullable(),
    createdAt: z.date(),
  })
  .meta({ id: 'Institution' });
const tenantListItem = tenantDto.extend({ usersCount: z.number().int(), instancesCount: z.number().int() });
const slug = z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'slug: minúsculas, dígitos e hífen').min(2).max(60);
const timezone = z.string().min(1).max(64).refine((tz) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}, 'fuso horário IANA inválido');

export const platformRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; appUrl: string }> = async (app, { ctx, appUrl }) => {
  const meta = { tags: ['platform'], security: bearer };
  const guard = app.requirePlatformAdmin;
  const actor = (req: { platform?: { adminId: string } | undefined; ip: string }) => ({ platformAdminId: req.platform!.adminId, ip: req.ip });

  app.get(
    '/platform/tenants',
    { preHandler: guard, schema: { ...meta, description: 'Instituições com status e contagem de usuários e números.', response: { 200: z.object({ items: z.array(tenantListItem) }), ...authErrors } } },
    async () => ({ items: await listTenants(ctx.db) }),
  );

  app.post(
    '/platform/tenants',
    {
      preHandler: guard,
      schema: { ...meta, body: z.object({ name: z.string().trim().min(1).max(120), slug, timezone: timezone.optional() }), response: { 201: tenantDto, ...authErrors } },
    },
    async (req, reply) => {
      const t = await createTenant(ctx.db, req.body);
      await audit(ctx.db, { ...actor(req), tenantId: t.id, action: 'tenant.create', targetType: 'tenant', targetId: t.id });
      return reply.status(201).send(tenantView(t));
    },
  );

  app.patch(
    '/platform/tenants/:id',
    {
      preHandler: guard,
      schema: {
        ...meta,
        description: 'Edita, suspende (status suspended: usuários não logam, agente e envio param) ou reativa a instituição.',
        params: idParam,
        body: z.object({
          name: z.string().trim().min(1).max(120).optional(),
          timezone: timezone.optional(),
          status: tenantStatusDto.optional(),
          suspendedReason: z.string().trim().max(500).optional(),
        }),
        response: { 200: tenantDto, ...authErrors },
      },
    },
    async (req) => {
      const before = await getTenant(ctx.db, req.params.id);
      const t = await updateTenant(ctx.db, req.params.id, req.body);
      const action =
        req.body.status === 'suspended' && before.status !== 'suspended'
          ? 'tenant.suspend'
          : req.body.status === 'active' && before.status !== 'active'
            ? 'tenant.reactivate'
            : 'tenant.update';
      await audit(ctx.db, { ...actor(req), tenantId: t.id, action, targetType: 'tenant', targetId: t.id, metadata: { fields: Object.keys(req.body) } });
      if (action !== 'tenant.update') app.invalidateAllUsers();
      return tenantView(t);
    },
  );

  app.post(
    '/platform/tenants/:id/master',
    {
      preHandler: guard,
      schema: {
        ...meta,
        description: 'Cria o master (admin) da instituição e envia o convite por e-mail (ele define a própria senha pelo link, 7 dias). inviteSent=false se o e-mail falhou (reenvie entrando na instituição: POST /users/{id}/invite).',
        params: idParam,
        body: z.object({ name: z.string().trim().min(1).max(120), email: z.email().max(254) }),
        response: { 201: z.object({ user: userDto, inviteSent: z.boolean() }), ...authErrors },
      },
    },
    async (req, reply) => {
      const r = await createMaster(ctx.db, req.params.id, req.body);
      await audit(ctx.db, { ...actor(req), tenantId: req.params.id, action: 'tenant.master_create', targetType: 'user', targetId: r.user.id });
      const inviteSent = await sendInvite({ db: ctx.db, mailer: app.mailer, appUrl, log: app.log }, r.user);
      return reply.status(201).send({ user: r.user, inviteSent });
    },
  );

  app.post(
    '/platform/tenants/:id/enter',
    {
      preHandler: guard,
      schema: {
        ...meta,
        description: 'Entra na instituição como admin (usuário oculto da plataforma). Devolve um token com o tenant ativo; reconecte o Socket.IO com ele. Tudo o que fizer lá vai para o audit_log.',
        params: idParam,
        response: { 200: z.object({ accessToken: z.string(), tokenType: z.literal('Bearer'), tenant: tenantDto }), ...authErrors },
      },
    },
    async (req) => {
      const [tenant, admin] = await Promise.all([getTenant(ctx.db, req.params.id), getPlatformAdmin(ctx.db, req.platform!.adminId)]);
      const proxyUserId = await ensureProxyUser(ctx.db, tenant.id, admin);
      await audit(ctx.db, { ...actor(req), tenantId: tenant.id, userId: proxyUserId, action: 'tenant.enter', targetType: 'tenant', targetId: tenant.id, userAgent: req.headers['user-agent'] });
      return {
        accessToken: app.signPlatformToken({ adminId: admin.id, tenantId: tenant.id, proxyUserId }),
        tokenType: 'Bearer' as const,
        tenant: tenantView(tenant),
      };
    },
  );

  app.post(
    '/platform/exit',
    { preHandler: guard, schema: { ...meta, description: 'Sai da instituição: token de plataforma sem tenant.', response: { 200: z.object({ accessToken: z.string(), tokenType: z.literal('Bearer') }), ...authErrors } } },
    async (req) => {
      if (req.platform!.tenantId) await audit(ctx.db, { ...actor(req), tenantId: req.platform!.tenantId, action: 'tenant.exit', targetType: 'tenant', targetId: req.platform!.tenantId });
      return { accessToken: app.signPlatformToken({ adminId: req.platform!.adminId, tenantId: null, proxyUserId: null }), tokenType: 'Bearer' as const };
    },
  );

  app.get(
    '/platform/metrics',
    {
      preHandler: guard,
      schema: {
        ...meta,
        description: 'Métricas gerais da plataforma e por instituição.',
        response: {
          200: z.object({
            tenants: z.object({ total: z.number().int(), active: z.number().int(), suspended: z.number().int() }),
            users: z.object({ total: z.number().int(), active: z.number().int() }),
            instances: z.object({ total: z.number().int(), connected: z.number().int() }),
            conversations: z.object({ last24h: z.number().int(), last30d: z.number().int() }),
            messages: z.object({ sentToday: z.number().int() }),
            aiSpendUsdMonth: z.number(),
            perTenant: z.array(
              z.object({
                tenantId: z.uuid(),
                name: z.string(),
                status: tenantStatusDto,
                users: z.number().int(),
                conversations30d: z.number().int(),
                messagesSentToday: z.number().int(),
                aiSpendUsdMonth: z.number(),
              }),
            ),
          }),
          ...authErrors,
        },
      },
    },
    async () => platformMetrics(ctx.db),
  );

  app.get(
    '/platform/audit-log',
    {
      preHandler: guard,
      schema: {
        ...meta,
        description: 'Trilha de auditoria (mais recente primeiro): entradas e ações do super admin, administração de usuários.',
        querystring: pagination.extend({ tenantId: z.uuid().optional() }),
        response: {
          200: page(
            z.object({
              id: z.uuid(),
              platformAdminId: z.uuid().nullable(),
              adminName: z.string().nullable(),
              userId: z.uuid().nullable(),
              tenantId: z.uuid().nullable(),
              tenantName: z.string().nullable(),
              action: z.string(),
              targetType: z.string().nullable(),
              targetId: z.string().nullable(),
              method: z.string().nullable(),
              path: z.string().nullable(),
              statusCode: z.number().int().nullable(),
              ip: z.string().nullable(),
              createdAt: z.date(),
            }),
          ),
          ...authErrors,
        },
      },
    },
    async (req) => listAudit(ctx.db, req.query),
  );
};
