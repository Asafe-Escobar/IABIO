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
    /** Resolves the current state of a token's user (cached briefly). */
    resolveUser: (user: AuthUser) => Promise<AuthUser | null>;
    /** Drops the cached state of a user (call after changing role/active). */
    invalidateUser: (userId: string) => void;
    /** preHandler: requires the INTERNAL_API_TOKEN (service-to-service). */
    requireInternal: preHandlerAsyncHookHandler;
    signAccessToken: (user: AuthUser) => string;
  }
}

/**
 * Re-reads the user behind a token: returns the current role, or null if the user no longer
 * exists or was deactivated. Lets deactivation/demotion take effect before the token expires.
 */
export type UserLookup = (user: AuthUser) => Promise<AuthUser | null>;

export interface AuthPluginOptions {
  jwtSecret: string;
  jwtExpiresIn: string;
  internalToken: string;
  userLookup: UserLookup;
  /** How long a lookup result is reused (ms). */
  userCacheTtlMs?: number;
}

const isRole = (v: unknown): v is UserRole => typeof v === 'string' && (USER_ROLES as readonly string[]).includes(v);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const JWT_ALGORITHM = 'HS256';

/**
 * The only way a token becomes a user (HTTP and Socket.IO): rejects tokens that are
 * correctly signed but lack a valid user id, tenant id or role.
 */
export function claimsToUser(payload: unknown): AuthUser | null {
  if (!payload || typeof payload !== 'object') return null;
  const { sub, tid, role } = payload as Record<string, unknown>;
  if (typeof sub !== 'string' || !UUID_RE.test(sub)) return null;
  if (typeof tid !== 'string' || !UUID_RE.test(tid)) return null;
  if (!isRole(role)) return null;
  return { id: sub, tenantId: tid, role };
}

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
      sign: { algorithm: JWT_ALGORITHM, expiresIn: opts.jwtExpiresIn },
      verify: { algorithms: [JWT_ALGORITHM] },
      formatUser: (payload) => {
        const user = claimsToUser(payload);
        if (!user) throw unauthorized('Token inválido');
        return user;
      },
    });

    const ttl = opts.userCacheTtlMs ?? 30_000;
    const cache = new Map<string, { at: number; user: AuthUser | null }>();
    const resolveUser = async (user: AuthUser) => {
      const key = `${user.tenantId}:${user.id}`;
      const hit = cache.get(key);
      if (hit && Date.now() - hit.at < ttl) return hit.user;
      const current = await opts.userLookup(user);
      if (cache.size > 10_000) cache.clear();
      cache.set(key, { at: Date.now(), user: current });
      return current;
    };
    app.decorate('resolveUser', resolveUser);
    app.decorate('invalidateUser', (userId: string) => {
      for (const key of cache.keys()) if (key.endsWith(`:${userId}`)) cache.delete(key);
    });

    const authenticate = async (request: FastifyRequest, _reply: FastifyReply) => {
      try {
        await request.jwtVerify();
      } catch {
        throw unauthorized('Token ausente, inválido ou expirado');
      }
      // The token says who; the database says whether they still may, and with which role.
      const current = await resolveUser(request.user);
      if (!current) throw unauthorized('Usuário inativo ou removido');
      request.user = current;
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
