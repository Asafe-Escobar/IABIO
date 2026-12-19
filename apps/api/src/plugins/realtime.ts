import fp from 'fastify-plugin';
import { Server, type Socket } from 'socket.io';
import { claimsToUser, type AuthUser } from './auth.js';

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
      let user: AuthUser | null;
      try {
        user = await app.resolveUser(fromToken);
      } catch {
        return next(new Error('UNAVAILABLE'));
      }
      if (!user) return next(new Error('UNAUTHORIZED'));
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

    app.decorate('io', io);
    app.decorate('realtime', {
      emitToTenant: (tenantId, event, payload) => {
        io.to(tenantRoom(tenantId)).emit(event, payload);
      },
      emitToUser: (userId, event, payload) => {
        io.to(userRoom(userId)).emit(event, payload);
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
