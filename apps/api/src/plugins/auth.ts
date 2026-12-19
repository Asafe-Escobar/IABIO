import { timingSafeEqual, createHash } from 'node:crypto';
import fastifyJwt from '@fastify/jwt';
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import fp from 'fastify-plugin';
import { USER_ROLES, type UserRole } from '@crm/shared';
import { forbidden, unauthorized } from '../errors.js';

export { USER_ROLES, type UserRole };

/** Claims carried by the access token. Tenant always comes from here, never from the request. */
export interface AccessTokenClaims {
  sub: string; // user id
  tid: string; // tenant id
  role: UserRole;
}

export interface AuthUser {
  id: string;
  tenantId: string;
  role: UserRole;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AccessTokenClaims;
    user: AuthUser;
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    /** preHandler: requires a valid Bearer access token. */
    authenticate: preHandlerAsyncHookHandler;
    /** preHandler: requires a valid token AND one of the roles. */
    requireRole: (...roles: UserRole[]) => preHandlerAsyncHookHandler;
    /** preHandler: requires the INTERNAL_API_TOKEN (service-to-service). */
    requireInternal: preHandlerAsyncHookHandler;
    signAccessToken: (user: AuthUser) => string;
  }
}

export interface AuthPluginOptions {
  jwtSecret: string;
  jwtExpiresIn: string;
  internalToken: string;
}

const isRole = (v: unknown): v is UserRole => typeof v === 'string' && (USER_ROLES as readonly string[]).includes(v);

/** Constant-time comparison that does not leak the length of the expected value. */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export const authPlugin = fp<AuthPluginOptions>(
  async (app, opts) => {
    await app.register(fastifyJwt, {
      secret: opts.jwtSecret,
      sign: { expiresIn: opts.jwtExpiresIn },
      formatUser: (payload) => {
        if (typeof payload.sub !== 'string' || typeof payload.tid !== 'string' || !isRole(payload.role)) {
          throw unauthorized('Token inválido');
        }
        return { id: payload.sub, tenantId: payload.tid, role: payload.role };
      },
    });

    const authenticate = async (request: FastifyRequest, _reply: FastifyReply) => {
      try {
        await request.jwtVerify();
      } catch {
        throw unauthorized('Token ausente, inválido ou expirado');
      }
    };

    app.decorate('authenticate', authenticate);

    app.decorate('requireRole', (...roles: UserRole[]) => {
      const allowed = new Set(roles);
      return async (request: FastifyRequest, reply: FastifyReply) => {
        await authenticate(request, reply);
        if (!allowed.has(request.user.role)) throw forbidden('Perfil sem permissão para esta ação');
      };
    });

    app.decorate('requireInternal', async (request: FastifyRequest) => {
      const header = request.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : (request.headers['x-internal-token'] ?? '');
      if (typeof token !== 'string' || !token || !safeEqual(token, opts.internalToken)) {
        throw unauthorized('Token interno inválido');
      }
    });

    app.decorate('signAccessToken', (user: AuthUser) => app.jwt.sign({ sub: user.id, tid: user.tenantId, role: user.role }));
  },
  { name: 'auth' },
);
