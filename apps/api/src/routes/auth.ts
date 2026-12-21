import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { EncryptionKey } from '@crm/shared';
import { AppError, errorResponseSchema, forbidden, unauthorized } from '../errors.js';
import { sql, type User } from '@crm/db';
import { USER_ROLES } from '@crm/shared';
import { acceptInvite, getInvite, requestPasswordReset, resetPassword } from '../services/account.js';
import { checkUserTotp, disableUserTotp, enableUserTotp, setupUserTotp } from '../services/user-totp.js';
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

const activeTenantDto = z.object({ id: z.uuid(), name: z.string(), slug: z.string(), status: tenantStatusDto }).nullable();
/** GET /auth/me: a tenant user, or the super admin (with the tenant it entered, if any). */
export const sessionDto = z
  .discriminatedUnion('kind', [
    userDto.extend({ kind: z.literal('user'), activeTenant: activeTenantDto, twoFactorEnabled: z.boolean() }),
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

export const authRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx; keys: EncryptionKey[]; appUrl: string }> = async (app, { ctx, keys, appUrl }) => {
  const tags = ['auth'];
  const mailCtx = () => ({ db: ctx.db, mailer: app.mailer, appUrl, log: app.log });
  const userSession = async (user: User) => {
    const tenant = await getTenant(ctx.db, user.tenantId);
    return { ...user, kind: 'user' as const, twoFactorEnabled: !!user.totpEnabledAt, activeTenant: { id: tenant.id, name: tenant.name, slug: tenant.slug, status: tenant.status } };
  };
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
      activeTenant: tenant ? { id: tenant.id, name: tenant.name, slug: tenant.slug, status: tenant.status } : null,
    };
  };

  app.post(
    '/auth/login',
    {
      preHandler: loginLimits,
      schema: {
        tags,
        description:
          'Login. Usuário de instituição: token direto (403 TENANT_SUSPENDED se a instituição estiver suspensa); master com 2FA ativo: totpRequired e depois POST /auth/totp. Super admin: sempre segundo fator TOTP (totpRequired ou, no primeiro login, totpSetupRequired com o segredo) e depois POST /auth/totp.',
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
      if (user.totpEnabledAt) {
        return { totpRequired: true as const, challengeToken: app.jwt.sign({ typ: 'totp', sub: user.id, tid: user.tenantId, k: 'user' }, { expiresIn: CHALLENGE_TTL }) };
      }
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
        description: 'Segundo fator (super admin, ou master com 2FA ativo): código de 6 dígitos do app autenticador. No super admin, o primeiro código válido ativa o TOTP. Um código nunca vale duas vezes.',
        body: z.object({ challengeToken: z.string().min(1).max(2000), code: z.string().regex(/^\d{6}$/) }),
        response: { 200: z.object({ accessToken: z.string(), tokenType: z.literal('Bearer'), user: sessionDto }), ...authErrors, 429: errorResponseSchema },
      },
    },
    async (req) => {
      let adminId: string;
      let userTenantId: string | null = null;
      try {
        const claims = app.jwt.verify<{ typ?: string; sub?: string; tid?: string; k?: string }>(req.body.challengeToken);
        if (claims.typ !== 'totp' || !claims.sub) throw new Error('not a challenge');
        adminId = claims.sub;
        if (claims.k === 'user') {
          if (!claims.tid) throw new Error('no tenant');
          userTenantId = claims.tid;
        }
      } catch {
        throw unauthorized('Desafio inválido ou expirado: faça login de novo');
      }
      if (userTenantId) {
        // Institution user with 2FA: still active, tenant still active, code not reused.
        const user = await getUser(ctx, userTenantId, adminId).catch(() => null);
        const tenant = user ? await getTenant(ctx.db, userTenantId) : null;
        if (!user?.active || user.invitationPending || !user.totpEnabledAt) throw unauthorized('Desafio inválido ou expirado: faça login de novo');
        if (tenant?.status !== 'active') throw new AppError('TENANT_SUSPENDED', 'Instituição suspensa');
        const row = await checkUserTotp(ctx.db, keys, user, req.body.code, { lastLoginAt: sql`now()` });
        return { accessToken: app.signAccessToken({ id: row.id, tenantId: row.tenantId, role: row.role }), tokenType: 'Bearer' as const, user: await userSession(row) };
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
      return userSession(await getUser(ctx, req.user.tenantId, req.user.id));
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

  // ------------------------------------------------------------------ forgot / reset password
  const tokenSchema = z.string().min(20).max(200);
  app.post(
    '/auth/password/forgot',
    {
      preHandler: [
        app.rateLimit({ max: 10, timeWindow: '15 minutes', keyGenerator: (req) => `forgot-ip:${req.ip}` }),
        app.rateLimit({ max: 3, timeWindow: '1 hour', keyGenerator: (req) => `forgot-email:${emailKey(req.body)}` }),
      ],
      schema: {
        tags,
        description:
          'Esqueci a senha: responde 202 sempre (não revela se o e-mail existe). Se houver conta ativa, envia {APP_URL}/reset-password?token=... (30 min, uso único; pedir de novo invalida o link anterior).',
        body: z.object({ email: z.email().max(254) }),
        response: { 202: z.object({ status: z.literal('sent') }), ...authErrors, 429: errorResponseSchema },
      },
    },
    async (req, reply) => {
      // Everything (lookup, token, audit, e-mail) after the answer: the response time is the same
      // whether the account exists or not.
      const { email } = req.body;
      const ip = req.ip;
      setImmediate(() => {
        requestPasswordReset(mailCtx(), email)
          .then((hit) => (hit ? audit(ctx.db, { tenantId: hit.tenantId, userId: hit.userId, action: 'user.password_reset_request', targetType: 'user', targetId: hit.userId, ip }) : undefined))
          .catch((err: unknown) => req.log.error({ err: String(err) }, 'password reset request failed'));
      });
      return reply.status(202).send({ status: 'sent' as const });
    },
  );

  app.post(
    '/auth/password/reset',
    {
      preHandler: app.rateLimit({ max: 10, timeWindow: '15 minutes', keyGenerator: (req) => `reset-ip:${req.ip}` }),
      schema: {
        tags,
        description:
          'Nova senha pelo link do e-mail. 400 TOKEN_INVALID (inválido, expirado ou usado); 422 UNPROCESSABLE pela regra de senha (details newPassword). Derruba as sessões abertas.',
        body: z.object({ token: tokenSchema, newPassword: z.string().min(1).max(256) }),
        response: { 204: z.null(), ...authErrors, 429: errorResponseSchema },
      },
    },
    async (req, reply) => {
      const user = await resetPassword(ctx.db, req.body.token, req.body.newPassword);
      app.invalidateUser(user.id);
      await audit(ctx.db, { tenantId: user.tenantId, userId: user.id, action: 'user.password_reset', targetType: 'user', targetId: user.id, ip: req.ip });
      return reply.status(204).send(null);
    },
  );

  // ------------------------------------------------------------------ invites
  const inviteLimit = app.rateLimit({ max: 30, timeWindow: '15 minutes', keyGenerator: (req) => `invite-ip:${req.ip}` });
  app.get(
    '/auth/invites/:token',
    {
      preHandler: inviteLimit,
      schema: {
        tags,
        description: 'Dados do convite para a tela de aceite. 400 TOKEN_INVALID se inválido, expirado ou usado.',
        params: z.object({ token: tokenSchema }),
        response: { 200: z.object({ email: z.string(), name: z.string(), tenantName: z.string(), role: z.enum(USER_ROLES), expiresAt: z.date() }), ...authErrors, 429: errorResponseSchema },
      },
    },
    async (req) => getInvite(ctx.db, req.params.token),
  );

  app.post(
    '/auth/invites/accept',
    {
      preHandler: inviteLimit,
      schema: {
        tags,
        description: 'Aceita o convite definindo a senha (regra de senha forte; 422 com details password) e já entra: devolve o token.',
        body: z.object({ token: tokenSchema, password: z.string().min(1).max(256), name: z.string().trim().min(1).max(120).optional() }),
        response: { 200: z.object({ accessToken: z.string(), tokenType: z.literal('Bearer'), user: sessionDto }), ...authErrors, 429: errorResponseSchema },
      },
    },
    async (req) => {
      const user = await acceptInvite(ctx.db, req.body.token, req.body.password, req.body.name);
      app.invalidateUser(user.id);
      await audit(ctx.db, { tenantId: user.tenantId, userId: user.id, action: 'user.invite_accept', targetType: 'user', targetId: user.id, ip: req.ip });
      return { accessToken: app.signAccessToken({ id: user.id, tenantId: user.tenantId, role: user.role }), tokenType: 'Bearer' as const, user: await userSession(user) };
    },
  );

  // ------------------------------------------------------------------ optional 2FA (masters)
  const master = [app.requireRole('admin'), app.rateLimit({ max: 10, timeWindow: '15 minutes', keyGenerator: (req) => `2fa:${req.user?.id ?? req.ip}` })];
  const ownUser = async (req: { user: { tenantId: string; id: string; platformAdminId?: string | undefined } }) => {
    if (req.user.platformAdminId) throw forbidden('O super admin usa o TOTP da plataforma');
    return getUser(ctx, req.user.tenantId, req.user.id);
  };
  app.post(
    '/auth/2fa/setup',
    {
      preHandler: master,
      schema: {
        tags,
        security: bearer,
        description: 'Master: começa a ativar a verificação em duas etapas (opcional). Devolve o segredo e o otpauth:// para o app autenticador; confirme com POST /auth/2fa/enable. 409 se já ativa.',
        response: { 200: z.object({ otpauthUrl: z.string(), secret: z.string() }), ...authErrors },
      },
    },
    async (req) => setupUserTotp(ctx.db, keys, await ownUser(req)),
  );
  app.post(
    '/auth/2fa/enable',
    {
      preHandler: master,
      schema: { tags, security: bearer, description: 'Confirma a 2FA com um código do app; a partir daí o login pede o código.', body: z.object({ code: z.string().regex(/^\d{6}$/) }), response: { 204: z.null(), ...authErrors } },
    },
    async (req, reply) => {
      await enableUserTotp(ctx.db, keys, await ownUser(req), req.body.code);
      await audit(ctx.db, { tenantId: req.user.tenantId, userId: req.user.id, action: 'user.2fa_enable', targetType: 'user', targetId: req.user.id, ip: req.ip });
      return reply.status(204).send(null);
    },
  );
  app.post(
    '/auth/2fa/disable',
    {
      preHandler: master,
      schema: {
        tags,
        security: bearer,
        description: 'Desativa a 2FA (exige a senha e um código atual). Perdeu o app? Peça ao super admin.',
        body: z.object({ password: z.string().min(1).max(256), code: z.string().regex(/^\d{6}$/) }),
        response: { 204: z.null(), ...authErrors },
      },
    },
    async (req, reply) => {
      await disableUserTotp(ctx.db, keys, await ownUser(req), req.body.password, req.body.code);
      await audit(ctx.db, { tenantId: req.user.tenantId, userId: req.user.id, action: 'user.2fa_disable', targetType: 'user', targetId: req.user.id, ip: req.ip });
      return reply.status(204).send(null);
    },
  );
};
