import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { EncryptionKey } from '@crm/shared';
import { errorResponseSchema, unauthorized } from '../errors.js';
import { tenantStatusDto, userDto } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { audit } from '../services/audit.js';
import {
  changePlatformAdminPassword,
  checkPassword,
  findPlatformAdminByEmail,
  finishTotp,
  getPlatformAdmin,
  getTenant,
  startTotp,
} from '../services/platform.js';
import { authenticateUser, changeOwnPassword, getUser, setPresence } from '../services/users.js';
import { authErrors, bearer } from './common.js';

/** Brute-force protection: per client IP (needs TRUST_PROXY behind a proxy) and per e-mail. */
export const LOGIN_LIMITS = {
  perIp: { max: 20, timeWindow: 60_000 },
  perEmail: { max: 10, timeWindow: 15 * 60_000 },
};
/** TOTP codes: few tries per challenge window. */
const TOTP_LIMIT = { max: 10, timeWindow: 15 * 60_000 };
const CHALLENGE_TTL = '5m';

/** Admin behind a challenge token (rate limit per admin, not only per IP); '' if unreadable. */
function challengeSubject(decode: (t: string) => unknown, body: unknown): string {
  const token = (body as { challengeToken?: unknown } | undefined)?.challengeToken;
  if (typeof token !== 'string') return '';
  try {
    const sub = (decode(token) as { sub?: unknown } | null)?.sub;
    return typeof sub === 'string' ? sub : '';
  } catch {
    return '';
  }
}

const emailKey = (body: unknown) => {
  const email = (body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
};

const activeTenantDto = z.object({ id: z.uuid(), name: z.string(), status: tenantStatusDto }).nullable();
/** GET /auth/me: a tenant user, or the super admin (with the tenant it entered, if any). */
export const sessionDto = z
  .discriminatedUnion('kind', [
    userDto.extend({ kind: z.literal('user'), activeTenant: activeTenantDto }),
    z.object({
      kind: z.literal('platform_admin'),
      id: z.uuid(),
      name: z.string(),
      email: z.string(),
      role: z.literal('admin').nullable(),
      tenantId: z.uuid().nullable(),
      mustChangePassword: z.boolean(),
      activeTenant: activeTenantDto,
    }),
  ])
  .meta({ id: 'Session' });

const loginResult = z.union([
  z.object({ accessToken: z.string(), tokenType: z.literal('Bearer'), user: userDto }),
  z.object({ totpRequired: z.literal(true), challengeToken: z.string() }),
  z.object({ totpSetupRequired: z.literal(true), challengeToken: z.string(), otpauthUrl: z.string(), secret: z.string() }),
]);

export const authRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; keys: EncryptionKey[] }> = async (app, { ctx, keys }) => {
  const tags = ['auth'];
  const loginLimits = [
    app.rateLimit({ ...LOGIN_LIMITS.perIp, keyGenerator: (req) => `login-ip:${req.ip}` }),
    app.rateLimit({ ...LOGIN_LIMITS.perEmail, keyGenerator: (req) => `login-email:${emailKey(req.body)}` }),
  ];

  const platformSession = async (adminId: string, tenantId: string | null) => {
    const admin = await getPlatformAdmin(ctx.db, adminId);
    const tenant = tenantId ? await getTenant(ctx.db, tenantId) : null;
    return {
      kind: 'platform_admin' as const,
      id: admin.id,
      name: admin.name,
      email: admin.email,
      role: tenant ? ('admin' as const) : null,
      tenantId: tenant?.id ?? null,
      mustChangePassword: admin.mustChangePassword,
      activeTenant: tenant ? { id: tenant.id, name: tenant.name, status: tenant.status } : null,
    };
  };

  app.post(
    '/auth/login',
    {
      preHandler: loginLimits,
      schema: {
        tags,
        description:
          'Login. Usuário de instituição: token direto (403 TENANT_SUSPENDED se a instituição estiver suspensa). Super admin: sempre segundo fator TOTP (totpRequired ou, no primeiro login, totpSetupRequired com o segredo) e depois POST /auth/totp.',
        body: z.object({ email: z.email().max(254), password: z.string().min(1).max(256) }),
        response: { 200: loginResult, ...authErrors, 429: errorResponseSchema },
      },
    },
    async (req) => {
      const admin = await findPlatformAdminByEmail(ctx.db, req.body.email);
      if (admin) {
        if (!admin.active || !(await checkPassword(admin.passwordHash, req.body.password))) {
          await audit(ctx.db, { platformAdminId: admin.id, action: 'platform.login_failed', ip: req.ip, userAgent: req.headers['user-agent'] });
          throw unauthorized('E-mail ou senha inválidos');
        }
        const challengeToken = app.jwt.sign({ typ: 'totp', sub: admin.id }, { expiresIn: CHALLENGE_TTL });
        const { setup } = await startTotp(ctx.db, keys, admin);
        return setup ? { totpSetupRequired: true as const, challengeToken, ...setup } : { totpRequired: true as const, challengeToken };
      }
      const user = await authenticateUser(ctx, req.body.email, req.body.password);
      const accessToken = app.signAccessToken({ id: user.id, tenantId: user.tenantId, role: user.role });
      return { accessToken, tokenType: 'Bearer' as const, user };
    },
  );

  app.post(
    '/auth/totp',
    {
      preHandler: [
        app.rateLimit({ ...TOTP_LIMIT, keyGenerator: (req) => `totp-ip:${req.ip}` }),
        app.rateLimit({ ...TOTP_LIMIT, keyGenerator: (req) => `totp-admin:${challengeSubject((t) => app.jwt.decode(t), req.body)}` }),
      ],
      schema: {
        tags,
        description: 'Segundo fator do super admin: código de 6 dígitos do app autenticador. O primeiro código válido ativa o TOTP.',
        body: z.object({ challengeToken: z.string().min(1).max(2000), code: z.string().regex(/^\d{6}$/) }),
        response: { 200: z.object({ accessToken: z.string(), tokenType: z.literal('Bearer'), user: sessionDto }), ...authErrors, 429: errorResponseSchema },
      },
    },
    async (req) => {
      let adminId: string;
      try {
        const claims = app.jwt.verify<{ typ?: string; sub?: string }>(req.body.challengeToken);
        if (claims.typ !== 'totp' || !claims.sub) throw new Error('not a challenge');
        adminId = claims.sub;
      } catch {
        throw unauthorized('Desafio inválido ou expirado: faça login de novo');
      }
      try {
        await finishTotp(ctx.db, keys, adminId, req.body.code);
      } catch (err) {
        await audit(ctx.db, { platformAdminId: adminId, action: 'platform.login_failed', ip: req.ip, userAgent: req.headers['user-agent'], metadata: { step: 'totp' } });
        throw err;
      }
      await audit(ctx.db, { platformAdminId: adminId, action: 'platform.login', ip: req.ip, userAgent: req.headers['user-agent'] });
      return { accessToken: app.signPlatformToken({ adminId, tenantId: null, proxyUserId: null }), tokenType: 'Bearer' as const, user: await platformSession(adminId, null) };
    },
  );

  /** Accepts a tenant user's token or any super admin token. */
  const anySession = async (req: Parameters<typeof app.authenticate>[0], reply: Parameters<typeof app.authenticate>[1]) => {
    const raw = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    let typ: unknown;
    try {
      typ = app.jwt.decode<{ typ?: unknown }>(raw)?.typ;
    } catch {
      typ = undefined;
    }
    if (typ === 'platform') return app.requirePlatformAdmin.call(app, req, reply);
    return app.authenticate.call(app, req, reply);
  };

  app.get(
    '/auth/me',
    { preHandler: anySession, schema: { tags, security: bearer, response: { 200: sessionDto, ...authErrors } } },
    async (req) => {
      if (req.platform) return platformSession(req.platform.adminId, req.platform.tenantId);
      const [user, tenant] = await Promise.all([getUser(ctx, req.user.tenantId, req.user.id), getTenant(ctx.db, req.user.tenantId)]);
      return { ...user, kind: 'user' as const, activeTenant: { id: tenant.id, name: tenant.name, status: tenant.status } };
    },
  );

  app.post(
    '/auth/password',
    {
      preHandler: [app.rateLimit({ max: 10, timeWindow: 15 * 60_000, keyGenerator: (req) => `pwd-ip:${req.ip}` }), anySession],
      schema: {
        tags,
        security: bearer,
        description:
          'Troca a própria senha (obrigatória no primeiro acesso). Regra: 12+ caracteres com minúscula, maiúscula, dígito e símbolo, sem a parte do e-mail antes do @; 422 com details[].message por regra quebrada.',
        body: z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().min(1).max(256) }),
        response: { 204: z.null(), ...authErrors },
      },
    },
    async (req, reply) => {
      if (req.platform) {
        await changePlatformAdminPassword(ctx.db, req.platform.adminId, req.body.currentPassword, req.body.newPassword);
        app.invalidateAllUsers();
        await audit(ctx.db, { platformAdminId: req.platform.adminId, action: 'user.password_change', targetType: 'platform_admin', targetId: req.platform.adminId, ip: req.ip });
      } else {
        await changeOwnPassword(ctx, req.user.tenantId, req.user.id, req.body.currentPassword, req.body.newPassword);
        app.invalidateUser(req.user.id);
        await audit(ctx.db, { tenantId: req.user.tenantId, userId: req.user.id, action: 'user.password_change', targetType: 'user', targetId: req.user.id, ip: req.ip });
      }
      return reply.status(204).send(null);
    },
  );

  app.put(
    '/auth/me/presence',
    {
      preHandler: app.authenticate,
      schema: { tags, security: bearer, body: z.object({ online: z.boolean() }), response: { 200: userDto, ...authErrors } },
    },
    async (req) => setPresence(ctx, req.user.tenantId, req.user.id, req.body.online),
  );
};
