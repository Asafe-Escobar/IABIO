import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { errorResponseSchema } from '../errors.js';
import { userDto } from '../schemas.js';
import type { ServiceCtx } from '../services/context.js';
import { authenticateUser, getUser, setPresence } from '../services/users.js';
import { authErrors, bearer } from './common.js';

/** Brute-force protection: per client IP (needs TRUST_PROXY behind a proxy) and per e-mail. */
export const LOGIN_LIMITS = {
  perIp: { max: 20, timeWindow: 60_000 },
  perEmail: { max: 10, timeWindow: 15 * 60_000 },
};

const emailKey = (body: unknown) => {
  const email = (body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
};

export const authRoutes: FastifyPluginAsyncZod<{ ctx: ServiceCtx }> = async (app, { ctx }) => {
  app.post(
    '/auth/login',
    {
      preHandler: [
        app.rateLimit({ ...LOGIN_LIMITS.perIp, keyGenerator: (req) => `login-ip:${req.ip}` }),
        app.rateLimit({ ...LOGIN_LIMITS.perEmail, keyGenerator: (req) => `login-email:${emailKey(req.body)}` }),
      ],
      schema: {
        tags: ['auth'],
        body: z.object({ email: z.email().max(254), password: z.string().min(1).max(256) }),
        response: { 200: z.object({ accessToken: z.string(), tokenType: z.literal('Bearer'), user: userDto }), ...authErrors, 429: errorResponseSchema },
      },
    },
    async (req) => {
      const user = await authenticateUser(ctx, req.body.email, req.body.password);
      const accessToken = app.signAccessToken({ id: user.id, tenantId: user.tenantId, role: user.role });
      return { accessToken, tokenType: 'Bearer' as const, user };
    },
  );

  app.get(
    '/auth/me',
    { preHandler: app.authenticate, schema: { tags: ['auth'], security: bearer, response: { 200: userDto, ...authErrors } } },
    async (req) => {
      const user = await getUser(ctx, req.user.tenantId, req.user.id);
      return user;
    },
  );

  app.put(
    '/auth/me/presence',
    {
      preHandler: app.authenticate,
      schema: { tags: ['auth'], security: bearer, body: z.object({ online: z.boolean() }), response: { 200: userDto, ...authErrors } },
    },
    async (req) => setPresence(ctx, req.user.tenantId, req.user.id, req.body.online),
  );
};
