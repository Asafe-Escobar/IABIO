import fp from 'fastify-plugin';
import { Server, type Socket } from 'socket.io';
import type { ZodType } from 'zod';
import { z } from 'zod';
import { contactDto, conversationDto, handoffDto, instanceUpdatedDto, messageDto, messageView, opportunityDto, qualificationDto } from '../schemas.js';
import { claimsToUser, sessionRevoked, type AuthUser } from './auth.js';

/**
 * Events pushed to the panel over Socket.IO. Rooms: `tenant:<id>` (everyone in the tenant)
 * and `user:<id>` (a single attendant). Payloads are the same DTOs the REST API returns.
 */
export const REALTIME_EVENTS = [
  'contact.updated',
  'opportunity.updated',
  'conversation.updated',
  'message.created',
  'message.updated',
  'handoff.created',
  'handoff.accepted',
  'qualification.updated',
  'instance.updated',
  'session.expired',
] as const;
export type RealtimeEvent = (typeof REALTIME_EVENTS)[number];

/**
 * Payload of each event = the REST DTO (same OpenAPI schema), so the panel reuses its types and
 * columns that the API never exposes (e.g. messages.raw) never reach the browser.
 * `instance.updated` (from the gateway) is cut to `instanceUpdatedDto`; `session.expired` is `{}`.
 */
export const REALTIME_PAYLOADS: Partial<Record<RealtimeEvent, ZodType>> = {
  'contact.updated': contactDto,
  'opportunity.updated': opportunityDto,
  'conversation.updated': conversationDto,
  'message.created': messageDto,
  'message.updated': messageDto,
  'handoff.created': handoffDto,
  'handoff.accepted': handoffDto,
  'qualification.updated': qualificationDto,
  'instance.updated': instanceUpdatedDto,
  'session.expired': z.object({}),
};

export interface RealtimeBus {
  emitToTenant(tenantId: string, event: RealtimeEvent, payload: unknown): void;
  emitToUser(userId: string, event: RealtimeEvent, payload: unknown): void;
  /** Disconnects every socket of a user (deactivation, role change). */
  disconnectUser(userId: string): void;
}

export const tenantRoom = (tenantId: string) => `tenant:${tenantId}`;
export const userRoom = (userId: string) => `user:${userId}`;

declare module 'fastify' {
  interface FastifyInstance {
    realtime: RealtimeBus;
    io: Server;
  }
}

interface SocketData {
  user: AuthUser;
  expiresAt: number | undefined;
}

/** setTimeout max (~24.8 days); longer expirations are re-armed. */
const MAX_TIMER_MS = 2_147_483_647;

export const realtimePlugin = fp<{ corsOrigins: string[] }>(
  async (app, opts) => {
    const io = new Server<Record<string, never>, Record<string, (payload: unknown) => void>, Record<string, never>, SocketData>(
      app.server,
      {
        path: '/socket.io',
        serveClient: false,
        cors: { origin: opts.corsOrigins.length ? opts.corsOrigins : false, credentials: true },
      },
    );

    io.use(async (socket: Socket, next) => {
      const raw: unknown = socket.handshake.auth?.['token'];
      const token = typeof raw === 'string' ? raw.replace(/^Bearer /, '') : '';
      let claims: { exp?: number };
      try {
        claims = app.jwt.verify<{ exp?: number }>(token);
      } catch {
        return next(new Error('UNAUTHORIZED'));
      }
      const fromToken = claimsToUser(claims);
      if (!fromToken) return next(new Error('UNAUTHORIZED'));
      let user: AuthUser | null | 'suspended';
      try {
        user = await app.resolveUser(fromToken);
      } catch {
        return next(new Error('UNAVAILABLE'));
      }
      if (!user || user === 'suspended' || sessionRevoked(fromToken, user)) return next(new Error('UNAUTHORIZED'));
      socket.data.user = user;
      socket.data.expiresAt = typeof claims.exp === 'number' ? claims.exp * 1000 : undefined;
      next();
    });

    io.on('connection', (socket) => {
      const user = socket.data.user;
      void socket.join([tenantRoom(user.tenantId), userRoom(user.id)]);
      // The socket must not outlive its token: drop it at `exp`; the client reconnects with a fresh one.
      const { expiresAt } = socket.data;
      if (expiresAt !== undefined) {
        let timer: NodeJS.Timeout;
        const arm = () => {
          const ms = expiresAt - Date.now();
          if (ms <= 0) {
            socket.emit('session.expired', {});
            socket.disconnect(true);
            return;
          }
          timer = setTimeout(arm, Math.min(ms, MAX_TIMER_MS));
          timer.unref();
        };
        arm();
        socket.on('disconnect', () => clearTimeout(timer));
      }
    });

    /** DTO-shaped payload, or undefined (logged, not sent) if it does not match: never throws after a commit. */
    const shape = (event: RealtimeEvent, payload: unknown) => {
      const schema = REALTIME_PAYLOADS[event];
      if (!schema) return payload;
      const isMessage = (event === 'message.created' || event === 'message.updated') && payload && typeof payload === 'object';
      const parsed = schema.safeParse(isMessage ? messageView(payload) : payload);
      if (parsed.success) return parsed.data;
      app.log.error({ event, issues: parsed.error.issues.map((i) => i.path.join('.')) }, 'realtime payload does not match its DTO; not sent');
      return undefined;
    };

    app.decorate('io', io);
    app.decorate('realtime', {
      emitToTenant: (tenantId, event, payload) => {
        const data = shape(event, payload);
        if (data !== undefined) io.to(tenantRoom(tenantId)).emit(event, data);
      },
      emitToUser: (userId, event, payload) => {
        const data = shape(event, payload);
        if (data !== undefined) io.to(userRoom(userId)).emit(event, data);
      },
      disconnectUser: (userId) => {
        io.in(userRoom(userId)).disconnectSockets(true);
      },
    } satisfies RealtimeBus);

    // Fastify owns the HTTP server and closes it; here we only drop sockets so close() doesn't hang.
    app.addHook('preClose', async () => {
      io.disconnectSockets(true);
      io.engine.close();
    });
  },
  { name: 'realtime', dependencies: ['auth'] },
);
