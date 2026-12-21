import { timingSafeEqual, createHash } from 'node:crypto';
import fastifyJwt from '@fastify/jwt';
import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import fp from 'fastify-plugin';
import { USER_ROLES, type UserRole } from '@crm/shared';
import { AppError, forbidden, unauthorized } from '../errors.js';

export { USER_ROLES, type UserRole };

/**
 * Claims carried by the access token. Tenant always comes from here, never from the request.
 * `typ: 'user'` (or absent, older tokens): a tenant user. `typ: 'platform'`: the super admin;
 * with `tid` it is inside that tenant as admin through its hidden proxy user `uid`.
 */
export interface AccessTokenClaims {
  typ?: 'user' | 'platform' | 'totp'; // totp: 5-min login challenge, never an access token
  sub: string; // user id, or platform admin id when typ = platform
  tid?: string; // tenant id (active tenant for the super admin)
  role?: UserRole;
  uid?: string; // proxy user id (super admin inside a tenant)
  k?: 'user'; // totp challenge of an institution user (else: the super admin)
}

export interface AuthUser {
  id: string;
  tenantId: string;
  role: UserRole;
  /** Set when the super admin acts inside this tenant (id = its proxy user). */
  platformAdminId?: string | undefined;
  mustChangePassword?: boolean | undefined;
  /** Doctor role: may read every doctor's records in the institution. */
  clinicalDirector?: boolean | undefined;
  /** Patient role: the contact this portal login belongs to. */
  patientContactId?: string | null | undefined;
  /** Doctor role: clinical profession (physician, nutritionist, nurse). */
  clinicalSpecialty?: string | null | undefined;
  /** From the token: when it was issued (seconds since epoch). */
  issuedAt?: number | undefined;
  /** From the database: tokens issued before this instant (ms) are revoked (password reset). */
  sessionsValidAfter?: number | null | undefined;
}

/** A token issued before the user's sessions were revoked. */
export function sessionRevoked(fromToken: AuthUser, current: AuthUser): boolean {
  return !!current.sessionsValidAfter && (fromToken.issuedAt ?? 0) * 1000 < current.sessionsValidAfter;
}

/** Routes every authenticated role may call (own session only). */
const SELF_SERVICE_PATHS = new Set(['/v1/auth/me', '/v1/auth/password', '/v1/auth/me/presence']);

/**
 * Sector isolation: clinical and patient roles only reach their own portal prefix; management
 * and reception (admin/manager/agent) keep the commercial CRM and never reach clinical routes
 * (those require the doctor role). Enforced on every request, not only hidden in the UI.
 */
export function portalAllows(role: UserRole, routeUrl: string): boolean {
  if (role === 'doctor') return routeUrl.startsWith('/v1/clinical') || SELF_SERVICE_PATHS.has(routeUrl);
  if (role === 'patient') return routeUrl.startsWith('/v1/patient') || SELF_SERVICE_PATHS.has(routeUrl);
  return true;
}

/** Super admin session (platform routes), from a `typ: 'platform'` token. */
export interface PlatformSession {
  adminId: string;
  tenantId: string | null;
  proxyUserId: string | null;
}

/** Routes a user who must change the password can still call. */
export const PASSWORD_CHANGE_ALLOWED = new Set(['/v1/auth/me', '/v1/auth/password']);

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
    resolveUser: (user: AuthUser) => Promise<AuthUser | null | 'suspended'>;
    /** Drops the cached state of a user (call after changing role/active). */
    invalidateUser: (userId: string) => void;
    /** preHandler: requires the INTERNAL_API_TOKEN (service-to-service). */
    requireInternal: preHandlerAsyncHookHandler;
    /** preHandler: requires a super admin token (with or without an active tenant). */
    requirePlatformAdmin: preHandlerAsyncHookHandler;
    signAccessToken: (user: AuthUser) => string;
    signPlatformToken: (s: PlatformSession) => string;
    /** Drops every cached user state. */
    invalidateAllUsers: () => void;
  }
  interface FastifyRequest {
    platform?: PlatformSession;
  }
}

/** Active super admin? (and whether it must change its password). */
export type PlatformAdminLookup = (adminId: string) => Promise<{ mustChangePassword: boolean } | null>;

/**
 * Re-reads the user behind a token: returns the current role, or null if the user no longer
 * exists or was deactivated. Lets deactivation/demotion take effect before the token expires.
 */
export type UserLookup = (user: AuthUser) => Promise<AuthUser | null | 'suspended'>;

export interface AuthPluginOptions {
  jwtSecret: string;
  jwtExpiresIn: string;
  internalToken: string;
  userLookup: UserLookup;
  platformAdminLookup?: PlatformAdminLookup;
  /** How long a lookup result is reused (ms). */
  userCacheTtlMs?: number;
}

const isRole = (v: unknown): v is UserRole => typeof v === 'string' && (USER_ROLES as readonly string[]).includes(v);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const JWT_ALGORITHM = 'HS256';

/** Every later log line of this request (incl. "request completed") carries tenant_id. */
export function bindTenantLog(request: FastifyRequest, reply: FastifyReply | undefined, tenantId: string) {
  const child = request.log.child({ tenant_id: tenantId });
  request.log = child;
  if (reply) reply.log = child;
}

/**
 * The only way a token becomes a user (HTTP and Socket.IO): rejects tokens that are
 * correctly signed but lack a valid user id, tenant id or role.
 */
export function claimsToUser(payload: unknown): AuthUser | null {
  if (!payload || typeof payload !== 'object') return null;
  const { typ, sub, tid, role, uid, iat } = payload as Record<string, unknown>;
  if (typeof sub !== 'string' || !UUID_RE.test(sub)) return null;
  if (typeof tid !== 'string' || !UUID_RE.test(tid)) return null;
  if (!isRole(role)) return null;
  const issuedAt = typeof iat === 'number' ? iat : undefined;
  if (typ === 'platform') {
    if (typeof uid !== 'string' || !UUID_RE.test(uid) || role !== 'admin') return null;
    return { id: uid, tenantId: tid, role, platformAdminId: sub, issuedAt };
  }
  if (typ !== undefined && typ !== 'user') return null;
  return { id: sub, tenantId: tid, role, issuedAt };
}

/** Super admin claims (any `typ: 'platform'` token), or null. */
export function claimsToPlatform(payload: unknown): PlatformSession | null {
  if (!payload || typeof payload !== 'object') return null;
  const { typ, sub, tid, uid } = payload as Record<string, unknown>;
  if (typ !== 'platform' || typeof sub !== 'string' || !UUID_RE.test(sub)) return null;
  const inTenant = typeof tid === 'string' && UUID_RE.test(tid) && typeof uid === 'string' && UUID_RE.test(uid);
  return { adminId: sub, tenantId: inTenant ? tid : null, proxyUserId: inTenant ? uid : null };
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
    const cache = new Map<string, { at: number; user: AuthUser | null | 'suspended' }>();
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
    app.decorate('invalidateAllUsers', () => cache.clear());

    const mustChangeGuard = (request: FastifyRequest, mustChange: boolean | undefined) => {
      if (mustChange && !PASSWORD_CHANGE_ALLOWED.has(request.routeOptions.url ?? '')) {
        throw new AppError('PASSWORD_CHANGE_REQUIRED', 'Troque a senha antes de continuar');
      }
    };

    const authenticate = async (request: FastifyRequest, _reply: FastifyReply) => {
      try {
        await request.jwtVerify();
      } catch {
        throw unauthorized('Token ausente, inválido ou expirado');
      }
      // The token says who; the database says whether they still may, and with which role.
      const current = await resolveUser(request.user);
      if (current === 'suspended') throw new AppError('TENANT_SUSPENDED', 'Instituição suspensa');
      if (!current || sessionRevoked(request.user, current)) throw unauthorized('Usuário inativo ou removido');
      if (!portalAllows(current.role, request.routeOptions.url ?? '')) throw forbidden('Perfil sem acesso a esta área do sistema');
      // The platform operator (proxy user) never sees clinical records (LGPD: health data).
      if (current.platformAdminId && /^\/v1\/(clinical|patient|anamnesis)(\/|$)/.test(request.routeOptions.url ?? '')) {
        throw forbidden('O operador da plataforma não acessa dados clínicos');
      }
      request.user = current;
      bindTenantLog(request, _reply, current.tenantId);
      mustChangeGuard(request, current.mustChangePassword);
    };

    app.decorate('requirePlatformAdmin', async (request: FastifyRequest) => {
      const header = request.headers.authorization ?? '';
      let session: PlatformSession | null = null;
      try {
        session = claimsToPlatform(app.jwt.verify(header.replace(/^Bearer /, '')));
      } catch {
        session = null;
      }
      if (!session) throw unauthorized('Token de administrador da plataforma ausente, inválido ou expirado');
      const admin = opts.platformAdminLookup ? await opts.platformAdminLookup(session.adminId) : null;
      if (!admin) throw unauthorized('Administrador inativo ou removido');
      request.platform = session;
      if (session.tenantId) bindTenantLog(request, undefined, session.tenantId);
      mustChangeGuard(request, admin.mustChangePassword);
    });

    app.decorate('authenticate', authenticate);

    app.decorate('requireRole', (...roles: UserRole[]) => {
      const allowed = new Set(roles);
      return async (request: FastifyRequest, reply: FastifyReply) => {
        await authenticate(request, reply);
        if (!allowed.has(request.user.role)) throw forbidden('Perfil sem permissão para esta ação');
      };
    });

    app.decorate('requireInternal', async (request: FastifyRequest, reply: FastifyReply) => {
      const header = request.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : (request.headers['x-internal-token'] ?? '');
      if (typeof token !== 'string' || !token || !safeEqual(token, opts.internalToken)) {
        throw unauthorized('Token interno inválido');
      }
      // Internal routes name the tenant in the query or body.
      const tid = (request.query as { tenantId?: unknown } | undefined)?.tenantId ?? (request.body as { tenantId?: unknown } | undefined)?.tenantId;
      if (typeof tid === 'string' && UUID_RE.test(tid)) bindTenantLog(request, reply, tid);
    });

    app.decorate('signAccessToken', (user: AuthUser) => app.jwt.sign({ typ: 'user', sub: user.id, tid: user.tenantId, role: user.role }));
    app.decorate('signPlatformToken', (s: PlatformSession) =>
      app.jwt.sign(
        s.tenantId && s.proxyUserId
          ? { typ: 'platform', sub: s.adminId, tid: s.tenantId, role: 'admin', uid: s.proxyUserId }
          : { typ: 'platform', sub: s.adminId },
      ),
    );
  },
  { name: 'auth' },
);
